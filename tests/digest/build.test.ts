import { describe, it, expect } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { upsertMessage, upsertChat, setChatTracking, insertItem, markItemStale, upsertContacts } from '../../src/db/repo.js';
import { buildDigest, splitForWhatsApp } from '../../src/digest/build.js';
import { FakeLlm, makeMsg } from '../fakes.js';
import type { NormalizedMessage } from '../../src/types.js';

const H = 3_600_000;
const DAY = 24 * H;
const NOW = Date.UTC(2026, 11, 3, 10, 12); // 15:42 IST
const G = '1201@g.us';
const DM = '919812345678@s.whatsapp.net';
const OTHER = '919000000001@s.whatsapp.net';

function setup(over: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profile = ProfileSchema.parse({
    timezone: 'Asia/Kolkata', trial: false,
    people: [{ name: 'Mr Sharma', phone: '+91 98123 45678', label: 'client' }],
    trackedGroups: [{ jid: G, name: 'Sharma SEO', client: 'Sharma', purpose: 'SEO' }],
    ...over,
  });
  upsertChat(db, { id: G, type: 'group', name: 'Sharma SEO' });
  setChatTracking(db, G, true, 'Sharma', 'SEO');
  upsertChat(db, { id: DM, type: 'individual', name: 'Mr Sharma' });
  upsertChat(db, { id: OTHER, type: 'individual', name: 'Random Co' });
  return { db, llm, profile };
}
function msg(db: ReturnType<typeof openDb>, p: Partial<NormalizedMessage>) {
  const m = makeMsg(p);
  upsertMessage(db, m);
  return m;
}
const period = { start: NOW - DAY, end: NOW };

describe('buildDigest contact names', () => {
  it('shows the contact name instead of a LID or a bare number', async () => {
    const { db, llm, profile } = setup();
    upsertChat(db, { id: '55@lid', type: 'individual', name: null });
    upsertChat(db, { id: '916381239308@s.whatsapp.net', type: 'individual', name: null });
    upsertChat(db, { id: '88@lid', type: 'individual', name: null });
    upsertContacts(db, [{ id: '55@lid', phoneJid: null, lid: null, savedName: null, pushName: 'Priya' }], 1);
    upsertContacts(db, [{ id: '916381239308@s.whatsapp.net', phoneJid: '916381239308@s.whatsapp.net', lid: null, savedName: 'Nurse Kavya', pushName: null }], 1);
    for (const [chatId, summary] of [['55@lid', 'asks for appointment'], ['916381239308@s.whatsapp.net', 'payment query'], ['88@lid', 'needs a call']] as const) {
      const m = msg(db, { chatId, senderJid: chatId, ts: NOW - H });
      insertItem(db, { chatId, sourceMessageId: m.id, kind: 'request', summary, openedAt: m.ts });
    }
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks.join('\n');
    expect(out).toContain('*Priya* — asks for appointment');
    expect(out).toContain('*Nurse Kavya* — payment query');
    expect(out).toContain('*Unknown contact* — needs a call');
    expect(out).not.toContain('@lid');
  });
});

describe('buildDigest LID-only people', () => {
  const ravi = { name: 'Ravi', phone: '', label: 'team', lid: '55@lid', role: 'designer' };
  it('names a LID-only sender with role in a tracked group', async () => {
    const { db, llm, profile } = setup({ people: [ravi] });
    msg(db, { chatId: G, chatType: 'group', chatName: 'Sharma SEO', senderJid: '55@lid', senderName: 'x', text: 'random chatter', ts: NOW - H });
    llm.queueText('digest');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).toContain('"sender":"Ravi (designer)"');
  });
  it('labels a LID-keyed one-to-one chat with the name and role', async () => {
    const { db, llm, profile } = setup({ people: [ravi] });
    upsertChat(db, { id: '55@lid', type: 'individual', name: null });
    msg(db, { chatId: '55@lid', senderJid: '55@lid', text: 'random chatter', ts: NOW - H });
    llm.queueText('digest');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).toContain('"chat":"Ravi (designer)"');
  });
  it('leaves out the DM of a LID-only muted person', async () => {
    const { db, llm, profile } = setup({ people: [{ name: 'Ravi', phone: '', label: 'muted', lid: '55@lid' }] });
    upsertChat(db, { id: '55@lid', type: 'individual', name: null });
    msg(db, { chatId: '55@lid', senderJid: '55@lid', text: 'secret chatter', ts: NOW - H });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'random chatter', ts: NOW - H });
    llm.queueText('digest');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).not.toContain('secret chatter');
    expect(llm.calls[0]!.user).toContain('random chatter');
  });
});

describe('buildDigest roles', () => {
  it('labels a tagged sender with their role', async () => {
    const { db, llm, profile } = setup({ people: [{ name: 'Ravi', phone: '+91 90000 00001', label: 'team', role: 'designer' }] });
    msg(db, { chatId: OTHER, senderJid: OTHER, senderName: 'Random', text: 'random chatter', ts: NOW - H });
    llm.queueText('digest');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).toContain('"sender":"Ravi (designer)"');
  });
});

describe('buildDigest', () => {
  it('numbered lines continue across sections; sections in order with waiting-on-you oldest first', async () => {
    const { db, llm, profile } = setup();
    const a = msg(db, { chatId: G, chatType: 'group', ts: NOW - 2 * DAY });
    const b = msg(db, { chatId: DM, ts: NOW - 5 * H });
    const l = msg(db, { chatId: OTHER, senderJid: OTHER, ts: NOW - 3 * H });
    const e = msg(db, { chatId: OTHER, senderJid: OTHER, ts: NOW - 2 * H });
    const s = msg(db, { chatId: OTHER, senderJid: OTHER, ts: NOW - 6 * DAY });
    insertItem(db, { chatId: DM, sourceMessageId: b.id, kind: 'request', summary: 'wants invoice', openedAt: b.ts });
    insertItem(db, { chatId: G, sourceMessageId: a.id, kind: 'request', summary: 'asked for keyword report', openedAt: a.ts });
    insertItem(db, { chatId: OTHER, sourceMessageId: l.id, kind: 'lead', summary: 'enquiry for SEO', openedAt: l.ts });
    insertItem(db, { chatId: OTHER, sourceMessageId: e.id, kind: 'expected_reply', summary: 'quote reply', openedAt: e.ts });
    const sid = insertItem(db, { chatId: OTHER, sourceMessageId: s.id, kind: 'request', summary: 'old thing', openedAt: s.ts });
    markItemStale(db, sid, NOW - H);
    const o = msg(db, { chatId: OTHER, senderJid: OTHER, text: 'please call me back', ts: NOW - 4 * H });
    insertItem(db, { chatId: OTHER, sourceMessageId: o.id, kind: 'request', summary: 'call back', openedAt: o.ts });
    msg(db, { chatId: DM, text: null, mediaType: 'document', ts: NOW - 90 * 60_000 });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'random chatter', ts: NOW - H });
    llm.queueText('• something else');
    const built = await buildDigest({ db, llm, profile, now: NOW }, period);
    const out = built.chunks.join('\n');
    expect(built.entries.map((e) => e.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(built.entries[0]!.itemId).not.toBeNull();
    expect(built.entries[0]!.line).toContain('1. *Sharma · SEO group* — asked for keyword report');
    const idx = ['📌 *WAITING ON YOU* (2)', '🎯 *NEW LEADS* (1)', '↩️ *REPLIES YOU WERE EXPECTING* (1)', '📋 *OTHER REQUESTS* (1)', '💬 *EVERYTHING ELSE*', '🕸️ *GONE STALE* (1)'].map((h) => out.indexOf(h));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((x, y) => x - y)).toEqual(idx);
    expect(out.indexOf('asked for keyword report')).toBeLessThan(out.indexOf('wants invoice'));
    expect(out).toContain('1. *Sharma · SEO group* — asked for keyword report  _(2d ago)_');
    expect(out).toContain('2. *Mr Sharma* — wants invoice  _(5h ago)_');
    expect(out).toContain('━━━━━━━━━━━━━━━');
    expect(out).toMatch(/^📅 \*Digest · \d{1,2} \w{3}, \d\d:\d\d\*$/m);
    expect(out).toContain('3. *Random Co* — enquiry for SEO');
    expect(out).toContain('4. *Random Co* — quote reply');
    expect(out).toContain('5. *Random Co* — call back');
    expect(out).toMatch(/6\. 📎 \*Mr Sharma\* sent a document/);
    expect(out).toContain('7. *Random Co* — old thing');
    expect(built.entries[5]!.itemId).toBeNull();
    expect(out).toContain('• something else'); // LLM bullets are not numbered
    expect(llm.calls[0]!.priority).toBe('digest');
    expect(llm.calls[0]!.user).not.toContain('enquiry'); // listed items' sources excluded (the lead msg text is "hello")
  });

  it('trial header present when trial is on', async () => {
    const { db, llm, profile } = setup({ trial: true });
    const m = msg(db, { chatId: DM, ts: NOW - H });
    insertItem(db, { chatId: DM, sourceMessageId: m.id, kind: 'request', summary: 'x', openedAt: m.ts });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period, { catchingUp: true })).chunks;
    const lines = out.join('\n').split('\n');
    expect(lines[0]).toBe('🧪 Trial digest — reply with corrections anytime.');
    expect(lines[1]).toBe('⏳ Still catching up on history.');
    expect(lines[2]).toMatch(/^📅 \*Digest · /);
  });

  it('group items show client and purpose', async () => {
    const { db, llm, profile } = setup();
    const m = msg(db, { chatId: G, chatType: 'group', ts: NOW - 30_000 });
    insertItem(db, { chatId: G, sourceMessageId: m.id, kind: 'request', summary: 'ping', openedAt: m.ts });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks.join('\n');
    expect(out).toContain('1. *Sharma · SEO group* — ping  _(just now)_');
  });

  it('media from tracked chat listed with open-chat pointer', async () => {
    const { db, llm, profile } = setup();
    msg(db, { chatId: G, chatType: 'group', text: null, mediaType: 'document', ts: NOW - H });
    msg(db, { chatId: DM, text: null, mediaType: 'image', ts: NOW - 2 * H });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks.join('\n');
    expect(llm.calls).toHaveLength(0);
    expect(out).toContain('💬 *EVERYTHING ELSE*');
    expect(out).toMatch(/\d\. 📎 \*Sharma · SEO group\* sent a document at \d\d:\d\d — open chat$/m);
    expect(out).toMatch(/\d\. 📎 \*Mr Sharma\* sent an image at \d\d:\d\d — open chat https:\/\/wa\.me\/919812345678/);
    expect(out).not.toMatch(/SEO group sent a document at \d\d:\d\d — open chat https/);
  });

  it('nothing new, and LLM failure fallback, muted/self excluded', async () => {
    const { db, llm, profile } = setup({ muted: [OTHER] });
    msg(db, { chatId: OTHER, senderJid: OTHER, ts: NOW - H });
    msg(db, { chatId: DM, fromMe: true, ts: NOW - H });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/✅ Nothing new since /);
    expect(llm.calls).toHaveLength(0);

    msg(db, { chatId: DM, text: 'hi there', ts: NOW - H });
    llm.failNext(new Error('down'));
    const out2 = (await buildDigest({ db, llm, profile }, period)).chunks.join('\n');
    expect(out2).toContain('(Summary unavailable right now.)');
  });

  it('non-client open requests are numbered under OTHER REQUESTS, not summarised by the LLM', async () => {
    const { db, llm, profile } = setup();
    const m = msg(db, { chatId: OTHER, senderJid: OTHER, text: 'please call me', ts: NOW - 3 * DAY });
    const id = insertItem(db, { chatId: OTHER, sourceMessageId: m.id, kind: 'request', summary: 'call back', openedAt: m.ts });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'random chatter', ts: NOW - H });
    llm.queueText('• chatter');
    const built = await buildDigest({ db, llm, profile, now: NOW }, period);
    const out = built.chunks.join('\n');
    expect(out).not.toContain('WAITING ON YOU');
    expect(out).toContain('📋 *OTHER REQUESTS* (1)\n1. *Random Co* — call back');
    expect(built.entries).toEqual([expect.objectContaining({ n: 1, itemId: id, messageId: m.id, chatId: OTHER })]);
    expect(llm.calls[0]!.user).not.toContain('please call me');
    expect(llm.calls[0]!.user).toContain('random chatter');
  });
});

describe('OTHER REQUESTS cap', () => {
  it('shows at most the digest length (short = 5), newest first, then an unnumbered "+N more" line', async () => {
    const { db, llm, profile } = setup({ digest: { times: ['09:00'], maxLength: 'short' } });
    for (let i = 1; i <= 8; i++) {
      const m = msg(db, { chatId: OTHER, senderJid: OTHER, text: `req ${i}`, ts: NOW - (10 - i) * H });
      insertItem(db, { chatId: OTHER, sourceMessageId: m.id, kind: 'request', summary: `request ${i}`, openedAt: m.ts });
    }
    const built = await buildDigest({ db, llm, profile, now: NOW }, period);
    const out = built.chunks.join('\n');
    expect(out).toContain('📋 *OTHER REQUESTS* (8)\n1. *Random Co* — request 8');
    expect(out).toContain('5. *Random Co* — request 4');
    expect(out).not.toContain('request 3');
    expect(out).toContain('+3 more — ask "other requests" to see all');
    expect(built.entries).toHaveLength(5);
  });

  it('medium allows 10 and shows no "more" line when everything fits', async () => {
    const { db, llm, profile } = setup({ digest: { times: ['09:00'], maxLength: 'medium' } });
    for (let i = 1; i <= 10; i++) {
      const m = msg(db, { chatId: OTHER, senderJid: OTHER, text: `req ${i}`, ts: NOW - (12 - i) * H });
      insertItem(db, { chatId: OTHER, sourceMessageId: m.id, kind: 'request', summary: `request ${i}`, openedAt: m.ts });
    }
    const built = await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(built.entries).toHaveLength(10);
    expect(built.chunks.join('\n')).not.toContain('more — ask');
  });
});

describe('splitForWhatsApp', () => {
  it('splits digest into chunks under 3500 chars at line boundaries', () => {
    const lines = Array.from({ length: 150 }, (_, i) => `• line ${i} ${'x'.repeat(50)}`);
    const text = lines.slice(0, 75).join('\n') + '\n\n' + lines.slice(75).join('\n');
    expect(text.length).toBeGreaterThan(8000);
    const chunks = splitForWhatsApp(text);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(3500);
    const all = new Set(lines);
    for (const c of chunks) for (const l of c.split('\n')) if (l) expect(all.has(l)).toBe(true);
    expect(chunks.join('\n').match(/• line \d+/g)).toHaveLength(150);
  });
  it('hard-splits only lines longer than max', () => {
    const chunks = splitForWhatsApp('a'.repeat(25) + '\nshort', 10);
    expect(chunks.every((c) => c.length <= 10)).toBe(true);
    expect(chunks.join('')).toContain('short');
  });

  it('own and muted messages cannot crowd older incoming messages out of the LLM input', async () => {
    const MUTED = '1299@g.us';
    const { db, llm, profile } = setup({ muted: [MUTED] });
    upsertChat(db, { id: MUTED, type: 'group', name: 'Noisy' });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'old but important', ts: NOW - 20 * H });
    for (let i = 0; i < 700; i++) msg(db, { chatId: OTHER, fromMe: true, text: `mine ${i}`, ts: NOW - 10 * H + i });
    for (let i = 0; i < 700; i++) msg(db, { chatId: MUTED, chatType: 'group', senderJid: OTHER, text: `noise ${i}`, ts: NOW - 5 * H + i });
    llm.queueText('• ok');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).toContain('old but important');
    expect(llm.calls[0]!.user).not.toContain('noise');
    expect(llm.calls[0]!.user).not.toContain('mine ');
  });

  it('the digest prompt includes the profile context', async () => {
    const { db, llm, profile } = setup({ about: 'We run a web agency', definitions: { lead: 'anyone asking for a quote', urgent: '', ignore: '' } });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'hello', ts: NOW - H });
    llm.queueText('• ok');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.system).toContain('We run a web agency');
    expect(llm.calls[0]!.system).toContain('anyone asking for a quote');
    expect(llm.calls[0]!.system).toContain('Sharma SEO');
  });

  it('@lid chats are labelled, prioritised and linked through their phone JID; no phone JID means no link', async () => {
    const { db, llm, profile } = setup();
    const LID = '77777@lid';
    const NOPN = '88888@lid';
    const r = msg(db, { chatId: LID, senderJid: '919812345678@s.whatsapp.net', chatPhoneJid: '919812345678@s.whatsapp.net', text: 'send invoice', ts: NOW - 5 * H });
    insertItem(db, { chatId: LID, sourceMessageId: r.id, kind: 'request', summary: 'wants invoice', openedAt: r.ts });
    msg(db, { chatId: LID, senderJid: '919812345678@s.whatsapp.net', chatPhoneJid: '919812345678@s.whatsapp.net', text: null, mediaType: 'document', ts: NOW - 2 * H });
    upsertChat(db, { id: NOPN, type: 'individual', name: 'Zed' });
    upsertMessage(db, makeMsg({ chatId: NOPN, senderJid: NOPN, senderName: 'Zed', text: 'hello there', ts: NOW - H }));
    llm.queueText('• Zed said hello');
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks.join('\n');
    expect(out).toContain('📌 *WAITING ON YOU* (1)\n1. *Mr Sharma* — wants invoice');
    expect(out).toMatch(/Mr Sharma\* sent a document at .* open chat https:\/\/wa\.me\/919812345678/);
    expect(out).not.toMatch(/wa\.me\/(77777|88888)/);
  });

  it('muting a phone number leaves its @lid chat out of the digest', async () => {
    const { db, llm, profile } = setup({ muted: ['919000000009@s.whatsapp.net'] });
    msg(db, { chatId: '99999@lid', senderJid: '919000000009@s.whatsapp.net', chatPhoneJid: '919000000009@s.whatsapp.net', text: 'buy now cheap', ts: NOW - H });
    msg(db, { chatId: OTHER, senderJid: OTHER, text: 'real message', ts: NOW - H });
    llm.queueText('• ok');
    await buildDigest({ db, llm, profile, now: NOW }, period);
    expect(llm.calls[0]!.user).not.toContain('buy now cheap');
    expect(llm.calls[0]!.user).toContain('real message');
  });
});

describe('buildDigest with an explicit window ("digest for last 2 days")', () => {
  it('limits Waiting on you to items opened in the window and says which window', async () => {
    const { db, llm, profile } = setup();
    const old = msg(db, { chatId: G, chatType: 'group', ts: NOW - 10 * DAY });
    const recent = msg(db, { chatId: DM, ts: NOW - DAY });
    insertItem(db, { chatId: G, sourceMessageId: old.id, kind: 'request', summary: 'old report request', openedAt: old.ts });
    insertItem(db, { chatId: DM, sourceMessageId: recent.id, kind: 'request', summary: 'wants invoice', openedAt: recent.ts });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, { start: NOW - 2 * DAY, end: NOW }, { windowLabel: 'the last 2 days' })).chunks.join('\n');
    expect(out).toContain('📅 *Digest for the last 2 days*');
    expect(out).toContain('wants invoice');
    expect(out).not.toContain('old report request');
  });

  it('without a window, Waiting on you still lists every open request', async () => {
    const { db, llm, profile } = setup();
    const old = msg(db, { chatId: G, chatType: 'group', ts: NOW - 10 * DAY });
    insertItem(db, { chatId: G, sourceMessageId: old.id, kind: 'request', summary: 'old report request', openedAt: old.ts });
    const out = (await buildDigest({ db, llm, profile, now: NOW }, period)).chunks.join('\n');
    expect(out).toContain('old report request');
  });
});

describe('missed calls in the digest', () => {
  it('lists missed calls in their own section, not in the LLM summary or media lines', async () => {
    const { db, llm, profile } = setup();
    msg(db, { id: 'CALL1', chatId: DM, senderJid: DM, text: '📞 Missed voice call', mediaType: 'call', ts: NOW - 2 * H });
    msg(db, { id: 'CALL2', chatId: OTHER, senderJid: OTHER, text: '📞 Missed video call', mediaType: 'call', ts: NOW - H });
    const { chunks } = await buildDigest({ db, llm, profile, now: NOW }, period);
    const out = chunks.join('\n');
    expect(out).toContain('📞 *MISSED CALLS* (2)');
    expect(out).toMatch(/• \*Mr Sharma\* — missed voice call at \d\d:\d\d · https:\/\/wa\.me\/919812345678/);
    expect(out).toContain('missed video call');
    expect(out).not.toContain('📎');
    expect(llm.calls).toHaveLength(0);
  });
});
