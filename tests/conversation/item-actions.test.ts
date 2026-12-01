import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { insertDigest, insertDigestEntries, insertItem, listItems, markItemStale, upsertChat, upsertMessage } from '../../src/db/repo.js';
import { executeCommand, labelAction } from '../../src/commands/commands.js';
import { executeItemAction } from '../../src/conversation/item-actions.js';
import { currentDigestRef } from '../../src/conversation/references.js';
import { FakeLlm, FakeWa, makeMsg } from '../fakes.js';

const NOW = 1_800_000_000_000;
const PRIYA = '919000000001@s.whatsapp.net';
const GROUP = '120363000000@g.us';

function setup(sentAt = NOW - 3_600_000) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const profilePath = join(mkdtempSync(join(tmpdir(), 'ia-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse({});
  saveProfile(profilePath, profile);
  const deps = {
    db, llm, wa: new FakeWa(), profilePath, now: NOW,
    getProfile: () => profile, setProfile: (p: Profile) => { profile = p; },
    runDigestNow: vi.fn(async () => {}), onDigestSettingsChanged: vi.fn(),
  };
  const mk = (chat: string, type: 'individual' | 'group', name: string | null, text: string, ts: number, kind: 'request' | 'lead' = 'request', summary = text) => {
    upsertChat(db, { id: chat, type, name });
    const m = makeMsg({ chatId: chat, chatType: type, chatName: name, senderJid: PRIYA, senderName: 'Priya', text, ts });
    upsertMessage(db, m);
    const id = insertItem(db, { chatId: chat, sourceMessageId: m.id, kind, summary, openedAt: ts });
    return { m, id };
  };
  const a = mk(PRIYA, 'individual', 'Priya', 'please send the quote', NOW - 7_200_000, 'request', 'wants the quote');
  upsertMessage(db, makeMsg({ chatId: PRIYA, senderJid: PRIYA, senderName: 'Priya', text: 'also the invoice', ts: NOW - 7_000_000 }));
  const b = mk(GROUP, 'group', 'Sharma Traders', 'invoice pending', NOW - 7_100_000, 'lead', 'invoice pending');
  const media = makeMsg({ chatId: PRIYA, senderJid: PRIYA, senderName: 'Priya', text: null, mediaType: 'document', ts: NOW - 6_000_000 });
  upsertMessage(db, media);
  const d = insertDigest(db, { sentAt, periodStart: 0, periodEnd: sentAt, trial: false, content: 'x' });
  insertDigestEntries(db, d, [
    { n: 1, itemId: a.id, messageId: a.m.id, chatId: PRIYA, line: '1. *Priya* — wants the quote' },
    { n: 2, itemId: b.id, messageId: b.m.id, chatId: GROUP, line: '2. *Sharma Traders* — invoice pending' },
    { n: 3, itemId: null, messageId: media.id, chatId: PRIYA, line: '3. 📎 Priya sent a document' },
  ]);
  return { db, llm, deps, a, b, media, ref: () => currentDigestRef(db, null)!, get profile() { return profile; } };
}
const st = (s: ReturnType<typeof setup>, id: number) => listItems(s.db).find((i) => i.id === id)!;

describe('labelAction', () => {
  it.each([
    ['not urgent', 'request', null],
    ['urgent', 'request', null],
    ['not a lead', 'lead', 'close'],
    ['not a lead', 'request', null],
    ["isn't a request, it's a lead", 'request', 'lead'],
    ['spam', 'lead', 'close'],
    ['junk', 'request', 'close'],
    ['lead', 'request', 'lead'],
    ['not spam', 'lead', null],
    ["isn't spam", 'request', null],
    ["don't ignore this", 'request', null],
    ['not junk, it is a lead', 'request', 'lead'],
    ['never irrelevant', 'lead', null],
  ] as const)('%s on a %s', (label, kind, want) => {
    expect(labelAction(label, kind)).toBe(want);
  });
});

describe('executeItemAction', () => {
  it('show returns original message, follow-ups and wa.me link', async () => {
    const s = setup();
    const r = await executeItemAction(s.deps, s.ref(), [1], { kind: 'show' });
    expect(r).toContain('Priya ·');
    expect(r).toContain('please send the quote');
    expect(r).toContain('also the invoice');
    expect(r).toContain('https://wa.me/919000000001');
  });
  it('show for a group names the group', async () => {
    const s = setup();
    expect(await executeItemAction(s.deps, s.ref(), [2], { kind: 'show' })).toContain('Group: "Sharma Traders" — open it in WhatsApp');
  });
  it('show works for a media entry', async () => {
    const s = setup();
    const r = await executeItemAction(s.deps, s.ref(), [3], { kind: 'show' });
    expect(r).toContain('document');
    expect(r).toContain('wa.me');
  });
  it('"1 and 2 are done" closes both and one undo reopens both', async () => {
    const s = setup();
    const r = await executeItemAction(s.deps, s.ref(), [1, 2], { kind: 'done' });
    expect(r).toMatch(/^Done: closed/);
    expect(st(s, s.a.id)).toMatchObject({ status: 'closed', closedBy: 'command' });
    expect(st(s, s.b.id).status).toBe('closed');
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 1)).toBe('Undone.');
    expect(st(s, s.a.id).status).toBe('open');
    expect(st(s, s.b.id).status).toBe('open');
  });
  it('done on a digest older than 24h asks for confirmation quoting the item', async () => {
    const s = setup(NOW - 25 * 3_600_000);
    const r = await executeItemAction(s.deps, s.ref(), [1], { kind: 'done' });
    expect(r).toContain('wants the quote');
    expect(r).toMatch(/Reply "yes"/);
    expect(st(s, s.a.id).status).toBe('open');
    await executeCommand(s.deps, { type: 'confirm' }, NOW + 1);
    expect(st(s, s.a.id).status).toBe('closed');
  });
  it('a quoted old digest closes without asking', async () => {
    const s = setup(NOW - 25 * 3_600_000);
    await executeItemAction(s.deps, { ...s.ref(), quoted: true }, [1], { kind: 'done' });
    expect(st(s, s.a.id).status).toBe('closed');
  });
  it('out-of-range and already-closed items are explained, not acted on', async () => {
    const s = setup();
    expect(await executeItemAction(s.deps, s.ref(), [1, 9], { kind: 'done' })).toBe('That digest only has items 1–3.');
    expect(st(s, s.a.id).status).toBe('open');
    await executeItemAction(s.deps, s.ref(), [2], { kind: 'done' });
    expect(await executeItemAction(s.deps, s.ref(), [2], { kind: 'done' })).toBe('2 was already closed.');
  });
  it('batch done closes the open ones and mentions the rest; one undo reopens only those', async () => {
    const s = setup();
    await executeItemAction(s.deps, s.ref(), [2], { kind: 'done' });
    const r = await executeItemAction(s.deps, s.ref(), [1, 2, 3], { kind: 'done' });
    expect(r).toContain('closed "wants the quote"');
    expect(r).toContain('2 was already closed.');
    expect(r).toContain('3 is a file, not a task.');
    expect(r).toContain('undo');
    expect(st(s, s.a.id).status).toBe('closed');
    expect(await executeCommand(s.deps, { type: 'undo' }, NOW + 1)).toBe('Undone.');
    expect(st(s, s.a.id).status).toBe('open');
    // the item closed by the earlier message stays closed: only one undo entry per message
    expect(st(s, s.b.id).status).toBe('closed');
  });
  it('batch done with nothing open left only explains', async () => {
    const s = setup();
    await executeItemAction(s.deps, s.ref(), [1], { kind: 'done' });
    expect(await executeItemAction(s.deps, s.ref(), [1, 3], { kind: 'done' })).toBe('1 was already closed. 3 is a file, not a task.');
  });
  it('confirming a close from an old digest also closes a stale item', async () => {
    const s = setup(NOW - 25 * 3_600_000);
    markItemStale(s.db, s.a.id, NOW - 1000);
    const r = await executeItemAction(s.deps, s.ref(), [1], { kind: 'done' });
    expect(r).toMatch(/Reply "yes"/);
    expect(await executeCommand(s.deps, { type: 'confirm' }, NOW + 1)).toMatch(/^Done/);
    expect(st(s, s.a.id).status).toBe('closed');
  });
  it('done and label on a media entry explain it is a file', async () => {
    const s = setup();
    expect(await executeItemAction(s.deps, s.ref(), [3], { kind: 'done' })).toBe('That one is a file, not a task — nothing to close.');
    expect(await executeItemAction(s.deps, s.ref(), [3], { kind: 'label', label: 'spam' })).toBe('That one is a file, not a task — nothing to close.');
  });
  it('label "not urgent" learns only; item stays open', async () => {
    const s = setup();
    const r = await executeItemAction(s.deps, s.ref(), [1], { kind: 'label', label: 'not urgent' });
    expect(st(s, s.a.id).status).toBe('open');
    expect(s.profile.examples).toMatchObject([{ excerpt: 'please send the quote', label: 'not urgent' }]);
    expect(r).toMatch(/undo/);
  });
  it('label "not a lead" on a lead closes it; undo reopens and forgets the example', async () => {
    const s = setup();
    await executeItemAction(s.deps, s.ref(), [2], { kind: 'label', label: 'not a lead' });
    expect(st(s, s.b.id).status).toBe('closed');
    await executeCommand(s.deps, { type: 'undo' }, NOW + 1);
    expect(st(s, s.b.id).status).toBe('open');
    expect(s.profile.examples).toHaveLength(0);
  });
  it('label "not a lead" on a request stores "request, not a lead" and keeps it open', async () => {
    const s = setup();
    await executeItemAction(s.deps, s.ref(), [1], { kind: 'label', label: 'not a lead' });
    expect(st(s, s.a.id)).toMatchObject({ status: 'open', kind: 'request' });
    expect(s.profile.examples[0]!.label).toBe('request, not a lead');
  });
  it("label \"isn't a request, it's a lead\" relabels; undo restores kind", async () => {
    const s = setup();
    await executeItemAction(s.deps, s.ref(), [1], { kind: 'label', label: "isn't a request, it's a lead" });
    expect(st(s, s.a.id).kind).toBe('lead');
    await executeCommand(s.deps, { type: 'undo' }, NOW + 1);
    expect(st(s, s.a.id).kind).toBe('request');
  });
  it('question on item 2 is answered from that chat', async () => {
    const s = setup();
    s.llm.queueJson({ intent: 'search', client: null, sinceDays: null, kinds: [] });
    s.llm.queueText('They say the invoice is pending [1].');
    const r = await executeItemAction(s.deps, s.ref(), [2], { kind: 'question', text: 'what did they ask?' });
    expect(r).toContain('invoice is pending');
    const answerPrompt = s.llm.calls.filter((c) => c.kind === 'text')[0]!.user;
    expect(answerPrompt).toContain('invoice pending');
    expect(answerPrompt).not.toContain('please send the quote');
    expect(s.llm.calls[0]!.system).toContain('The owner is replying to this earlier message of yours');
  });
});
