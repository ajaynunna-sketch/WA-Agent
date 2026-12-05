import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import type { proto } from '@whiskeysockets/baileys';
import { normalize } from '../../src/ingest/normalize.js';
import {
  GroupNames, contactsFrom, handleHistorySet, handleUpsert, isSelfChat, ownIdsFrom, type OwnIds,
} from '../../src/wa/events.js';

const fx = (n: string): proto.IWebMessageInfo =>
  JSON.parse(readFileSync(new URL(`../fixtures/baileys/${n}.json`, import.meta.url), 'utf8'));
const OWN: OwnIds = { jid: '910000000000@s.whatsapp.net', lid: '123456789@lid' };
const selfRaw = (id: string, remoteJid: string, text = 'what is pending?'): proto.IWebMessageInfo =>
  ({ key: { remoteJid, fromMe: true, id }, messageTimestamp: 1700000000, message: { conversation: text } });

describe('ownIdsFrom', () => {
  it('strips device suffixes from phone JID and LID', () => {
    expect(ownIdsFrom({ id: '910000000000:5@s.whatsapp.net', lid: '123456789:5@lid' })).toEqual(OWN);
    expect(ownIdsFrom({ id: '910000000000:5@s.whatsapp.net' })).toEqual({ jid: OWN.jid, lid: null });
  });
});

describe('isSelfChat', () => {
  it('matches phone JID and LID, with or without device suffix', () => {
    expect(isSelfChat('910000000000@s.whatsapp.net', OWN)).toBe(true);
    expect(isSelfChat('910000000000:3@s.whatsapp.net', OWN)).toBe(true);
    expect(isSelfChat('123456789@lid', OWN)).toBe(true);
    expect(isSelfChat('123456789:2@lid', OWN)).toBe(true);
    expect(isSelfChat('910000000001@s.whatsapp.net', OWN)).toBe(false);
    expect(isSelfChat('120363000000000001@g.us', OWN)).toBe(false);
    expect(isSelfChat('999@lid', { jid: OWN.jid, lid: null })).toBe(false);
  });
});

describe('normalize with several own ids', () => {
  it('detects a mention by LID and keeps the phone JID as own sender', () => {
    const raw = fx('extended-quote-mention');
    const ctx = raw.message!.extendedTextMessage!.contextInfo!;
    ctx.mentionedJid = ['123456789:5@lid'];
    ctx.participant = null;
    const e = normalize(raw, [OWN.jid, OWN.lid!], false);
    expect(e.kind === 'message' && e.msg.mentionsOwner).toBe(true);
    const own = normalize(fx('from-me'), [OWN.jid, OWN.lid!], false);
    expect(own.kind === 'message' && own.msg.senderJid).toBe(OWN.jid);
  });
});

describe('GroupNames', () => {
  it('caches names, applies updates and falls back to null', () => {
    const g = new GroupNames();
    expect(g.get('1@g.us')).toBeNull();
    g.setAll({ '1@g.us': { subject: 'Sharma Website' }, '2@g.us': { subject: '' } });
    expect(g.get('1@g.us')).toBe('Sharma Website');
    expect(g.get('2@g.us')).toBeNull();
    g.update([{ id: '1@g.us', subject: 'Sharma Web v2' }, { id: '3@g.us' }]);
    expect(g.get('1@g.us')).toBe('Sharma Web v2');
    expect(g.has('3@g.us')).toBe(false);
    expect(g.get('3@g.us')).toBeNull();
  });
});

describe('handleUpsert', () => {
  it('normalizes notify messages live and append as history; fills group names', () => {
    const names = new GroupNames();
    names.setAll({ '120363000000000001@g.us': { subject: 'Sharma Website' } });
    const live = handleUpsert({ type: 'notify', messages: [fx('text'), fx('group-text'), fx('reaction')] }, OWN, names);
    expect(live).toHaveLength(2);
    expect(live.every((e) => e.kind === 'message' && !e.msg.isHistory)).toBe(true);
    const grp = live[1]!;
    expect(grp.kind === 'message' && grp.msg.chatName).toBe('Sharma Website');
    const ind = live[0]!;
    expect(ind.kind === 'message' && ind.msg.chatName).toBeNull();

    const hist = handleUpsert({ type: 'append', messages: [fx('text')] }, OWN, new GroupNames());
    expect(hist[0]!.kind === 'message' && hist[0]!.msg.isHistory).toBe(true);
  });

  it('tags the source: notify is live, append is offline', () => {
    const live = handleUpsert({ type: 'notify', messages: [fx('text')] }, OWN, new GroupNames());
    const off = handleUpsert({ type: 'append', messages: [fx('text')] }, OWN, new GroupNames());
    expect(live[0]).toMatchObject({ kind: 'message', source: 'live' });
    expect(off[0]).toMatchObject({ kind: 'message', source: 'offline' });
  });

  it('unknown group name is null', () => {
    const e = handleUpsert({ type: 'notify', messages: [fx('group-text')] }, OWN, new GroupNames());
    expect(e[0]!.kind === 'message' && e[0]!.msg.chatName).toBeNull();
  });

  it('drops echoes of ids the agent just sent', () => {
    const skip = new Set(['A1']);
    const out = handleUpsert({ type: 'notify', messages: [selfRaw('A1', OWN.jid), selfRaw('B1', OWN.lid!)] }, OWN, new GroupNames(), skip);
    expect(out).toHaveLength(1);
    expect(out[0]!.kind === 'message' && out[0]!.msg.id).toBe('B1');
  });

  it('passes deletes and edits through', () => {
    const out = handleUpsert({ type: 'notify', messages: [fx('protocol-revoke'), fx('protocol-edit')] }, OWN, new GroupNames());
    expect(out.map((e) => e.kind)).toEqual(['delete', 'edit']);
  });
});

describe('handleHistorySet', () => {
  it('marks everything as history and learns group names from chats', () => {
    const names = new GroupNames();
    const out = handleHistorySet(
      { chats: [{ id: '120363000000000001@g.us', name: 'Sharma Website' }, { id: '910000000001@s.whatsapp.net', name: 'Asha' }],
        messages: [fx('text'), fx('group-text')] },
      OWN, names,
    );
    expect(out.map((e) => e.kind)).toEqual(['contacts', 'message', 'message']);
    const msgs = out.filter((e) => e.kind === 'message');
    expect(msgs.every((e) => e.msg.isHistory && e.source === 'history')).toBe(true);
    expect(msgs[1]!.msg.chatName).toBe('Sharma Website');
    expect(names.has('910000000001@s.whatsapp.net')).toBe(false);
  });
});

describe('contactsFrom', () => {
  it('maps saved and own names', () => {
    expect(contactsFrom([{ id: '911@s.whatsapp.net', lid: '55@lid', name: 'Ravi Kumar', notify: 'Ravi' }], OWN)).toEqual([
      { id: '911@s.whatsapp.net', phoneJid: '911@s.whatsapp.net', lid: '55@lid', savedName: 'Ravi Kumar', pushName: 'Ravi' },
    ]);
  });
  it('uses the LID id', () => {
    expect(contactsFrom([{ id: '55@lid', phoneNumber: '911@s.whatsapp.net' }], OWN)).toEqual([
      { id: '55@lid', phoneJid: '911@s.whatsapp.net', lid: '55@lid', savedName: null, pushName: null },
    ]);
  });
  it('drops the owner, groups and broadcast, and strips device suffixes', () => {
    const out = contactsFrom([
      { id: OWN.jid, name: 'Me' }, { id: '123456789:3@lid', name: 'Me' }, { id: '1@g.us', name: 'G' },
      { id: 'status@broadcast' }, { id: '9@newsletter' }, { id: null }, { id: '912:7@s.whatsapp.net', name: 'Asha' },
    ], OWN);
    expect(out.map((c) => c.id)).toEqual(['912@s.whatsapp.net']);
  });
});

describe('handleHistorySet contacts', () => {
  it('emits contacts from chats with names (saved names), skipping groups', () => {
    const out = handleHistorySet(
      { chats: [{ id: '912@s.whatsapp.net', name: 'Sharma Clinic' }, { id: '1@g.us', name: 'G' }], messages: [] }, OWN, new GroupNames(),
    );
    expect(out).toEqual([{ kind: 'contacts', contacts: [
      { id: '912@s.whatsapp.net', phoneJid: '912@s.whatsapp.net', lid: null, savedName: 'Sharma Clinic', pushName: null },
    ] }]);
  });
  it('emits contacts from ev.contacts', () => {
    const out = handleHistorySet({ contacts: [{ id: '913@s.whatsapp.net', name: 'Dr Rao' }], messages: [] }, OWN, new GroupNames());
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'contacts', contacts: [{ id: '913@s.whatsapp.net', savedName: 'Dr Rao' }] });
  });
});
