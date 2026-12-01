import { describe, it, expect, vi, beforeEach } from 'vitest';

const jobs: { expr: string; fn: () => unknown; opts: any; stopped: boolean }[] = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: (expr: string, fn: () => unknown, opts: any) => {
      const j = { expr, fn, opts, stopped: false };
      jobs.push(j);
      return { stop: () => { j.stopped = true; }, destroy: () => { j.stopped = true; } };
    },
  },
}));

import { openDb } from '../../src/db/schema.js';
import { ProfileSchema } from '../../src/profile/profile.js';
import { digestEntries, digestIdForMessage, insertItem, isSentByAgent, lastDigest, upsertMessage, upsertChat } from '../../src/db/repo.js';
import { startDigestScheduler, windowText } from '../../src/digest/scheduler.js';
import { FakeLlm, FakeWa, makeMsg } from '../fakes.js';

function setup(over: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const wa = new FakeWa();
  let profile = ProfileSchema.parse({ timezone: 'Asia/Kolkata', ...over });
  const s = startDigestScheduler({ db, llm, wa, profile: () => profile, isCatchingUp: () => false });
  return { db, llm, wa, s, set: (p: Record<string, unknown>) => { profile = ProfileSchema.parse({ timezone: 'Asia/Kolkata', ...p }); } };
}

beforeEach(() => { jobs.length = 0; });

describe('scheduler', () => {
  it('one cron job per time in profile timezone; reschedule replaces them', () => {
    const { s, set } = setup({ digest: { times: ['08:30', '20:45'] } });
    expect(jobs.map((j) => j.expr)).toEqual(['30 8 * * *', '45 20 * * *']);
    expect(jobs[0]!.opts.timezone).toBe('Asia/Kolkata');
    set({ digest: { times: ['07:00'] } });
    s.reschedule();
    expect(jobs.slice(0, 2).every((j) => j.stopped)).toBe(true);
    expect(jobs).toHaveLength(3);
    expect(jobs[2]!.expr).toBe('0 7 * * *');
    s.stop();
    expect(jobs[2]!.stopped).toBe(true);
  });

  it('paused profile sends nothing on scheduled run, but runNow sends', async () => {
    const { s, wa, db } = setup({ paused: true });
    await jobs[0]!.fn();
    expect(wa.sent).toHaveLength(0);
    expect(lastDigest(db)).toBeUndefined();
    await s.runNow();
    expect(wa.sent).toHaveLength(1);
  });

  it('scheduled digests are skipped while onboarding is pending, and run once it is done', async () => {
    const { wa, db, set } = setup({ onboarding: 'pending' });
    await jobs[0]!.fn();
    expect(wa.sent).toHaveLength(0);
    expect(lastDigest(db)).toBeUndefined();
    set({ onboarding: 'done' });
    await jobs[0]!.fn();
    expect(wa.sent).toHaveLength(1);
  });

  it('onSent gets the whole multi-part digest, not just the last chunk', async () => {
    const db = openDb(':memory:');
    const llm = new FakeLlm();
    const wa = new FakeWa();
    const seen: string[] = [];
    const profile = ProfileSchema.parse({ timezone: 'Asia/Kolkata' });
    const s = startDigestScheduler({ db, llm, wa, profile: () => profile, isCatchingUp: () => false, onSent: (c) => seen.push(c) });
    upsertMessage(db, makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' }));
    llm.queueText(Array.from({ length: 200 }, (_, i) => `• bullet number ${i} with some words`).join('\n'));
    await s.runNow();
    expect(wa.sent.length).toBeGreaterThan(1);
    expect(seen).toEqual([wa.sent.join('\n')]);
    expect(seen[0]).toContain('bullet number 0 ');
    expect(seen[0]).toContain('bullet number 199 ');
  });

  it('runNow sends chunks to self and records digest', async () => {
    const { s, wa, db, llm } = setup();
    upsertChat(db, { id: '919000000001@s.whatsapp.net', type: 'individual', name: 'Bob' });
    upsertMessage(db, makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' }));
    llm.queueText('• Bob said hi');
    await s.runNow();
    expect(wa.sent.length).toBeGreaterThanOrEqual(1);
    expect(wa.sent.join('\n')).toContain('Bob said hi');
    expect(isSentByAgent(db, 'sent-1')).toBe(true);
    const d = lastDigest(db)!;
    expect(d.trial).toBe(true);
    expect(d.content).toContain('Bob said hi');
    expect(d.periodEnd - d.periodStart).toBeGreaterThan(23 * 3_600_000);
    // next period starts at last digest
    await s.runNow();
    expect(lastDigest(db)!.periodStart).toBe(d.sentAt);
  });

  it('runNow with a window covers exactly that window', async () => {
    const { s, wa, db, llm } = setup({ trial: false });
    llm.queueText('• x');
    upsertChat(db, { id: '919000000001@s.whatsapp.net', type: 'individual', name: 'Bob' });
    upsertMessage(db, makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' }));
    const before = Date.now();
    await s.runNow({ sinceHours: 48 });
    const d = lastDigest(db)!;
    expect(d.periodEnd - d.periodStart).toBeGreaterThanOrEqual(2 * 24 * 3_600_000 - 5);
    expect(d.periodStart).toBeLessThanOrEqual(before - 2 * 24 * 3_600_000 + 5);
    expect(wa.sent.join('\n')).toContain('Digest for the last 2 days');
  });

  it('runNow records chunk ids and entries', async () => {
    const { s, db, llm } = setup();
    const m = makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' });
    upsertChat(db, { id: m.chatId, type: 'individual', name: 'Bob' });
    upsertMessage(db, m);
    insertItem(db, { chatId: m.chatId, sourceMessageId: m.id, kind: 'lead', summary: 'send quote', openedAt: m.ts });
    llm.queueText('• x');
    await s.runNow();
    const d = lastDigest(db)!;
    expect(digestIdForMessage(db, 'sent-1')).toBe(d.id);
    const es = digestEntries(db, d.id);
    expect(es.length).toBeGreaterThan(0);
    expect(es[0]!.n).toBe(1);
  });

  it('a send failing midway keeps the digest and its entries; sent chunks resolve to it', async () => {
    const { s, wa, db, llm } = setup();
    const m = makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' });
    upsertChat(db, { id: m.chatId, type: 'individual', name: 'Bob' });
    upsertMessage(db, m);
    insertItem(db, { chatId: m.chatId, sourceMessageId: m.id, kind: 'lead', summary: 'send quote', openedAt: m.ts });
    upsertMessage(db, makeMsg({ chatId: m.chatId, senderJid: m.chatId, ts: Date.now() - 500, text: 'more chatter' }));
    llm.queueText(Array.from({ length: 200 }, (_, i) => `• bullet number ${i} with some words`).join('\n'));
    const send = wa.sendToSelf.bind(wa);
    let n = 0;
    wa.sendToSelf = async (t: string) => { if (++n === 2) throw new Error('socket closed'); return send(t); };
    await expect(s.runNow()).rejects.toThrow('socket closed');
    const d = lastDigest(db)!;
    expect(d).toBeDefined();
    expect(digestIdForMessage(db, 'sent-1')).toBe(d.id);
    expect(digestEntries(db, d.id)[0]!.line).toContain('send quote');
  });

  it('a digest whose first chunk fails to send is not kept', async () => {
    const { s, wa, db, llm } = setup();
    upsertMessage(db, makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' }));
    llm.queueText('• x');
    wa.sendToSelf = async () => { throw new Error('socket closed'); };
    await expect(s.runNow()).rejects.toThrow('socket closed');
    expect(lastDigest(db)).toBeUndefined();
  });

  it('window in hours', async () => {
    const { s, wa, db, llm } = setup({ trial: false });
    llm.queueText('• x');
    upsertChat(db, { id: '919000000001@s.whatsapp.net', type: 'individual', name: 'Bob' });
    upsertMessage(db, makeMsg({ chatId: '919000000001@s.whatsapp.net', senderJid: '919000000001@s.whatsapp.net', ts: Date.now() - 1000, text: 'hi' }));
    await s.runNow({ sinceHours: 6 });
    const d = lastDigest(db)!;
    expect(Math.abs(d.periodEnd - d.periodStart - 6 * 3_600_000)).toBeLessThan(50);
    expect(wa.sent.join('\n')).toContain('📅 *Digest for the last 6 hours*');
  });

  it.each([[6, 'the last 6 hours'], [24, 'the last 24 hours'], [48, 'the last 2 days'], [168, 'the last week'], [30, 'the last 30 hours']])(
    'windowText(%i)', (h, label) => { expect(windowText(h)).toBe(label); });
});
