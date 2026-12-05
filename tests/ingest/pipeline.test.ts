import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { loadConfig } from '../../src/config.js';
import { createPipeline } from '../../src/ingest/pipeline.js';
import { GroupBatcher } from '../../src/ingest/batcher.js';
import { getChat, getMessage, listContactRows, listItems, setChatTracking } from '../../src/db/repo.js';
import { LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm, makeMsg } from '../fakes.js';
import { normalize, type WaEvent } from '../../src/ingest/normalize.js';
import type { proto } from '@whiskeysockets/baileys';
import type { NormalizedMessage } from '../../src/types.js';

const GROUP = '1203@g.us';
const NOW = 1_700_000_000_000 + 100 * 86_400_000;
const ev = (msg: NormalizedMessage): WaEvent => ({ kind: 'message', msg });
const status = (db: ReturnType<typeof openDb>, id: string) =>
  (db.prepare('SELECT classify_status s, embed_status e FROM messages WHERE id=?').get(id) as { s: string; e: string });
const vecCount = (db: ReturnType<typeof openDb>) =>
  (db.prepare('SELECT count(*) c FROM vec_messages').get() as { c: number }).c;

function setup(profileIn: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profile = ProfileSchema.parse({ onboarding: 'done', ...profileIn });
  const p = createPipeline({ db, llm, profile: () => profile, cfg: loadConfig({}), now: () => NOW });
  const classifyCalls = () => llm.calls.filter((c) => c.kind === 'json');
  return { db, llm, p, classifyCalls };
}
const fresh = (o: Partial<NormalizedMessage> = {}) => makeMsg({ ts: NOW - 1000, ...o });

describe('pipeline contacts', () => {
  it('stores contacts events', async () => {
    const { db, p } = setup();
    await p.handle({ kind: 'contacts', contacts: [{ id: '911@s.whatsapp.net', phoneJid: '911@s.whatsapp.net', lid: null, savedName: 'Ravi Kumar', pushName: null }] });
    expect(listContactRows(db)).toMatchObject([{ id: '911@s.whatsapp.net', savedName: 'Ravi Kumar', updatedAt: NOW }]);
  });
  it('stores the push name of a non-fromMe sender, not of fromMe', async () => {
    const { db, p, llm } = setup();
    llm.queueJson({ results: [] });
    await p.handle(ev(fresh({ id: 'pn1', chatId: '914@s.whatsapp.net', senderJid: '914@s.whatsapp.net', senderName: 'Priya' })));
    await p.handle(ev(fresh({ id: 'pn2', chatId: '915@s.whatsapp.net', senderJid: '910000000000@s.whatsapp.net', senderName: 'Owner', fromMe: true })));
    expect(listContactRows(db).map((r) => [r.id, r.pushName])).toEqual([['914@s.whatsapp.net', 'Priya']]);
  });
});

describe('pipeline group sender names', () => {
  it('stores the push name of a group participant, nothing for the group id', async () => {
    const { db, p, llm } = setup();
    llm.queueJson({ results: [] });
    await p.handle(ev(fresh({ id: 'gp1', chatId: GROUP, chatType: 'group', senderJid: '912@s.whatsapp.net', senderName: 'Suresh' })));
    expect(listContactRows(db).map((r) => [r.id, r.pushName])).toEqual([['912@s.whatsapp.net', 'Suresh']]);
  });
});

describe('pipeline', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('duplicate message is ignored', async () => {
    const { p, llm, classifyCalls } = setup();
    const m = fresh({ text: 'Please send the quote' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 's' }] });
    await p.handle(ev(m));
    await p.handle(ev(m));
    expect(classifyCalls()).toHaveLength(1);
    expect(llm.calls.filter((c) => c.kind === 'embed')).toHaveLength(1);
  });

  it('stores message and marks pending when LLM fails; retry completes it', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ text: 'Please send the quote' });
    // embed call is first; let it succeed, then the json call fails.
    llm.failNext(new LlmFormatError('bad json')); // consumed by embed -> embed pending too
    await p.handle(ev(m));
    expect(status(db, m.id)).toEqual({ s: 'pending', e: 'pending' });
    expect(getMessage(db, m.id)).toBeDefined();
    llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 'Send quote' }] });
    const n = await p.retryPending();
    expect(n).toBe(2);
    expect(status(db, m.id)).toEqual({ s: 'done', e: 'done' });
    expect(listItems(db, { status: 'open' })).toHaveLength(1);
    expect(vecCount(db)).toBe(1);
  });

  it('classification error alone leaves pending and does not throw', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ text: 'Please send the quote' });
    await p.handle(ev(m)); // no queued json -> FakeLlm throws
    expect(status(db, m.id)).toEqual({ s: 'pending', e: 'done' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'none', summary: '' }] });
    expect(await p.retryPending()).toBe(1);
    expect(status(db, m.id).s).toBe('done');
  });

  it('tracked group messages are batched', async () => {
    const { db, p, llm, classifyCalls } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', chatName: 'Acme', text: 'seed' })));
    setChatTracking(db, GROUP, true, 'Acme', 'support');
    const more = [1, 2, 3].map((i) => fresh({ chatId: GROUP, chatType: 'group', text: `batched ${i}` }));
    llm.queueJson({ results: more.map((m) => ({ messageId: m.id, kind: 'none', summary: '' })) });
    for (const m of more) await p.handle(ev(m));
    expect(classifyCalls().length).toBe(0);
    await vi.advanceTimersByTimeAsync(119_000);
    expect(classifyCalls().length).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(classifyCalls()).toHaveLength(1);
    for (const m of more) expect(classifyCalls()[0]!.user).toContain(m.text!);
    for (const m of more) expect(status(db, m.id).s).toBe('done');
  });

  it('batch flush failure marks all messages pending and does not throw', async () => {
    const { db, p, llm } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const a = fresh({ chatId: GROUP, chatType: 'group', text: 'need a' });
    const b = fresh({ chatId: GROUP, chatType: 'group', text: 'need b' });
    await p.handle(ev(a)); await p.handle(ev(b));
    await vi.advanceTimersByTimeAsync(130_000); // no queued json -> error
    expect(status(db, a.id).s).toBe('pending');
    expect(status(db, b.id).s).toBe('pending');
    llm.queueJson({ results: [a, b].map((m) => ({ messageId: m.id, kind: 'none', summary: '' })) });
    const before = llm.calls.filter((c) => c.kind === 'json').length;
    expect(await p.retryPending()).toBe(2);
    expect(llm.calls.filter((c) => c.kind === 'json').length - before).toBe(1); // one call per chat
    expect(status(db, a.id).s).toBe('done');
    expect(status(db, b.id).s).toBe('done');
  });

  it('untracked group without mention is skipped; with mention is classified', async () => {
    const { db, p, llm, classifyCalls } = setup();
    const a = fresh({ chatId: GROUP, chatType: 'group', text: 'random chatter here' });
    await p.handle(ev(a));
    expect(status(db, a.id).s).toBe('skipped');
    expect(classifyCalls()).toHaveLength(0);
    const b = fresh({ chatId: GROUP, chatType: 'group', text: 'can you check this', mentionsOwner: true });
    llm.queueJson({ results: [{ messageId: b.id, kind: 'request', summary: 'check' }] });
    await p.handle(ev(b));
    expect(status(db, b.id).s).toBe('done');
    expect(classifyCalls()).toHaveLength(1);
  });

  it('history older than 14 days is stored and embedded but not classified', async () => {
    const { db, p, classifyCalls } = setup();
    const m = makeMsg({ ts: NOW - 15 * 86_400_000, isHistory: true, text: 'old request please' });
    await p.handle(ev(m));
    expect(status(db, m.id)).toEqual({ s: 'skipped', e: 'done' });
    expect(classifyCalls()).toHaveLength(0);
  });

  it('recent history is classified with backfill embed priority', async () => {
    const { p, llm } = setup();
    const m = makeMsg({ ts: NOW - 86_400_000, isHistory: true, text: 'recent request please' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'none', summary: '' }] });
    await p.handle(ev(m));
    expect(llm.calls.find((c) => c.kind === 'embed')!.priority).toBe('backfill');
    expect(llm.calls.find((c) => c.kind === 'json')!.priority).toBe('backfill');
  });

  it('history classification uses backfill priority for own, batched and retried messages; live stays classify', async () => {
    const { db, p, llm, classifyCalls } = setup();
    const own = makeMsg({ ts: NOW - 86_400_000, isHistory: true, fromMe: true, text: 'will send it tomorrow' });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [] });
    await p.handle(ev(own));
    expect(classifyCalls().at(-1)!.priority).toBe('backfill');

    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const h = makeMsg({ chatId: GROUP, chatType: 'group', ts: NOW - 86_400_000, isHistory: true, text: 'old group request' });
    llm.queueJson({ results: [{ messageId: h.id, kind: 'none', summary: '' }] });
    await p.handle(ev(h));
    await vi.advanceTimersByTimeAsync(130_000);
    expect(classifyCalls().at(-1)!.priority).toBe('backfill');

    const r = makeMsg({ ts: NOW - 86_400_000, isHistory: true, text: 'retry me please' });
    await p.handle(ev(r)); // no queued json -> pending
    llm.queueJson({ results: [{ messageId: r.id, kind: 'none', summary: '' }] });
    await p.retryPending();
    expect(classifyCalls().at(-1)!.priority).toBe('backfill');

    const live = fresh({ text: 'live request please' });
    llm.queueJson({ results: [{ messageId: live.id, kind: 'none', summary: '' }] });
    await p.handle(ev(live));
    expect(classifyCalls().at(-1)!.priority).toBe('classify');
  });

  it('a team member posting from an @lid participant (with participantAlt) is recognised as team', async () => {
    const { db, p, llm, classifyCalls } = setup({ people: [{ name: 'Ravi', phone: '+91 99999 11111', label: 'team' }] });
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const raw = {
      key: { remoteJid: GROUP, fromMe: false, id: 'LID1', participant: '55555@lid', participantAlt: '919999911111@s.whatsapp.net' },
      pushName: 'Ravi', messageTimestamp: Math.floor((NOW - 1000) / 1000), message: { conversation: 'Sent the logo files to the client' },
    } as unknown as proto.IWebMessageInfo;
    const e = normalize(raw, ['910000000000@s.whatsapp.net'], false);
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [] });
    await p.handle(e);
    // routed as own/team (close-items prompt), not batched as a client message
    expect(classifyCalls()).toHaveLength(1);
    expect(classifyCalls()[0]!.user).toContain('Open items in this chat');
    expect(status(db, 'LID1').s).toBe('done');
  });

  it('muting a phone number also mutes its @lid-addressed chat', async () => {
    const { db, p, classifyCalls } = setup({ muted: ['919812345678@s.whatsapp.net'] });
    await p.handle(ev(fresh({ chatId: '77777@lid', senderJid: '919812345678@s.whatsapp.net', chatPhoneJid: '919812345678@s.whatsapp.net', text: 'Please send the quote' })));
    expect(classifyCalls()).toHaveLength(0);
    expect(getChat(db, '77777@lid')).toMatchObject({ phone_jid: '919812345678@s.whatsapp.net' });
  });

  it('muted chats are stored but skipped', async () => {
    const m = fresh({ text: 'Please send the quote' });
    const { db, p, classifyCalls } = setup({ muted: [m.chatId] });
    await p.handle(ev(m));
    expect(status(db, m.id).s).toBe('skipped');
    expect(classifyCalls()).toHaveLength(0);
  });

  it('own message routes to classifyOwnMessage and is marked done', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ fromMe: true, text: 'Will send it tomorrow' });
    llm.queueJson({ expectsReply: false, summary: '', addressesItemIds: [] });
    await p.handle(ev(m));
    expect(status(db, m.id).s).toBe('done');
  });

  it('delete event removes message, vector and item', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ text: 'Please send the quote' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 'q' }] });
    await p.handle(ev(m));
    expect(vecCount(db)).toBe(1);
    expect(listItems(db)).toHaveLength(1);
    await p.handle({ kind: 'delete', id: m.id });
    expect(getMessage(db, m.id)).toBeUndefined();
    expect(vecCount(db)).toBe(0);
    expect(listItems(db)).toHaveLength(0);
  });

  it('edit updates text and re-embeds', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ text: 'Please send the quote' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'none', summary: '' }] });
    await p.handle(ev(m));
    await p.handle({ kind: 'edit', id: m.id, text: 'Actually send the invoice' });
    expect(getMessage(db, m.id)!.text).toBe('Actually send the invoice');
    expect(llm.calls.filter((c) => c.kind === 'embed')).toHaveLength(2);
    expect(llm.calls.at(-1)!.user).toBe('Actually send the invoice');
    expect(vecCount(db)).toBe(1);
  });

  it('message without text or caption is not embedded', async () => {
    const { db, p, llm } = setup();
    const m = fresh({ text: null, mediaType: 'audio' });
    await p.handle(ev(m));
    expect(llm.calls).toHaveLength(0);
    expect(status(db, m.id)).toEqual({ s: 'skipped', e: 'none' });
  });

  it('group rename keeps tracked flag and batches; chat name is updated', async () => {
    const { db, p, llm, classifyCalls } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', chatName: 'Acme Ops', text: 'seed' })));
    setChatTracking(db, GROUP, true, 'Acme', 'support');
    const m = fresh({ chatId: GROUP, chatType: 'group', chatName: 'Acme Support (new)', text: 'need the report' });
    llm.queueJson({ results: [{ messageId: m.id, kind: 'request', summary: 'report' }] });
    await p.handle(ev(m));
    expect(getChat(db, GROUP)).toMatchObject({ name: 'Acme Support (new)', tracked: 1, client: 'Acme' });
    expect(classifyCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(classifyCalls()).toHaveLength(1);
    expect(listItems(db, { status: 'open' })).toHaveLength(1);
  });
});

describe('batch window durability', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('batched messages survive a restart: new pipeline on same db retries them', async () => {
    const { db, p, llm } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const ms = [1, 2].map((i) => fresh({ chatId: GROUP, chatType: 'group', text: `please do ${i}` }));
    for (const m of ms) await p.handle(ev(m));
    for (const m of ms) expect(status(db, m.id).s).toBe('pending');
    // original pipeline still holds them: its own retry must skip them
    expect(await p.retryPending()).toBe(0);
    expect(llm.calls.filter((c) => c.kind === 'json')).toHaveLength(0);
    // "restart": discard first pipeline/batcher, never flushing
    vi.clearAllTimers();
    const profile = ProfileSchema.parse({ onboarding: 'done' });
    const p2 = createPipeline({ db, llm, profile: () => profile, cfg: loadConfig({}), now: () => NOW });
    llm.queueJson({ results: ms.map((m) => ({ messageId: m.id, kind: 'request', summary: 'do it' })) });
    expect(await p2.retryPending()).toBe(2);
    expect(listItems(db, { status: 'open' })).toHaveLength(2);
    for (const m of ms) expect(status(db, m.id).s).toBe('done');
  });

  it('message deleted during the window is not classified; edited text is used', async () => {
    const { db, p, llm } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const gone = fresh({ chatId: GROUP, chatType: 'group', text: 'delete me please' });
    const kept = fresh({ chatId: GROUP, chatType: 'group', text: 'original wording' });
    await p.handle(ev(gone)); await p.handle(ev(kept));
    await p.handle({ kind: 'delete', id: gone.id });
    await p.handle({ kind: 'edit', id: kept.id, text: 'edited wording' });
    llm.queueJson({ results: [{ messageId: kept.id, kind: 'request', summary: 'k' }] });
    await vi.advanceTimersByTimeAsync(121_000);
    const calls = llm.calls.filter((c) => c.kind === 'json');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.user).toContain('edited wording');
    expect(calls[0]!.user).not.toContain('delete me please');
    expect(listItems(db).map((i) => i.sourceMessageId)).toEqual([kept.id]);
  });

  it('delete-only window makes no LLM call', async () => {
    const { db, p, llm } = setup();
    await p.handle(ev(fresh({ chatId: GROUP, chatType: 'group', text: 'seed' })));
    setChatTracking(db, GROUP, true);
    const m = fresh({ chatId: GROUP, chatType: 'group', text: 'oops wrong chat' });
    await p.handle(ev(m));
    await p.handle({ kind: 'delete', id: m.id });
    await vi.advanceTimersByTimeAsync(121_000);
    expect(llm.calls.filter((c) => c.kind === 'json')).toHaveLength(0);
    expect(listItems(db)).toHaveLength(0);
  });
});

describe('GroupBatcher', () => {
  it('uses injected clock, one flush per burst, never throws from timer', async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const clock = { setTimeout: (fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {} };
    const flushed: number[] = [];
    const log = vi.fn();
    const b = new GroupBatcher(500, async (_c, ms) => { flushed.push(ms.length); throw new Error('boom'); }, clock, log);
    b.add(makeMsg({ chatId: 'a@g.us' })); b.add(makeMsg({ chatId: 'a@g.us' }));
    b.add(makeMsg({ chatId: 'b@g.us' }));
    expect(timers.map((t) => t.ms)).toEqual([500, 500]);
    timers[0]!.fn();
    await Promise.resolve(); await Promise.resolve();
    expect(flushed).toEqual([2]);
    await b.flushAll();
    expect(flushed).toEqual([2, 1]);
    expect(log).toHaveBeenCalledTimes(2);
  });
});
