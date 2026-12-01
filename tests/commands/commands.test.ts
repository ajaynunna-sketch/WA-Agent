import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, saveProfile, type Profile } from '../../src/profile/profile.js';
import { getChat, insertDigest, insertItem, listItems, upsertChat, upsertMessage } from '../../src/db/repo.js';
import { makeMsg } from '../fakes.js';
import { parseCommand, executeCommand, type Command } from '../../src/commands/commands.js';
import { LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm, FakeWa } from '../fakes.js';

const NOW = 1_800_000_000_000;

function setup(init: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const wa = new FakeWa();
  const profilePath = join(mkdtempSync(join(tmpdir(), 'cmd-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse(init);
  saveProfile(profilePath, profile);
  const deps = {
    db, llm, wa, profilePath,
    getProfile: () => profile,
    setProfile: (p: Profile) => { profile = p; },
    runDigestNow: vi.fn(async () => {}),
    onDigestSettingsChanged: vi.fn(),
  };
  return { db, llm, wa, deps, get profile() { return profile; } };
}
const run = (s: ReturnType<typeof setup>, cmd: Command, now = NOW) => executeCommand(s.deps, cmd, now);

describe('parseCommand', () => {
  it('fast-paths yes/no/undo without the LLM', async () => {
    const llm = new FakeLlm();
    expect(await parseCommand(llm, ' Yes ', null)).toEqual({ type: 'confirm' });
    expect(await parseCommand(llm, 'CONFIRM', null)).toEqual({ type: 'confirm' });
    expect(await parseCommand(llm, 'cancel', null)).toEqual({ type: 'cancel' });
    expect(await parseCommand(llm, 'Undo', null)).toEqual({ type: 'undo' });
    expect(llm.calls).toHaveLength(0);
  });
  it('uses ask/small json and maps invalid output to not_a_command', async () => {
    const llm = new FakeLlm();
    llm.queueJson({ type: 'pause' });
    expect(await parseCommand(llm, 'pause please', null)).toEqual({ type: 'pause' });
    expect(llm.calls[0]!.priority).toBe('ask');
    llm.queueJson({ type: 'bogus' });
    expect(await parseCommand(llm, 'hmm', null)).toEqual({ type: 'not_a_command' });
  });
  it('maps a format error to not_a_command but rethrows transport errors', async () => {
    const llm = new FakeLlm();
    llm.failNext(new LlmFormatError('bad twice'));
    expect(await parseCommand(llm, 'hmm', null)).toEqual({ type: 'not_a_command' });
    llm.failNext(new TypeError('fetch failed'));
    await expect(parseCommand(llm, 'hmm', null)).rejects.toThrow('fetch failed');
  });
  it('JSON-quotes untrusted text', async () => {
    const llm = new FakeLlm();
    llm.queueJson({ type: 'not_a_command' });
    await parseCommand(llm, 'x\n"} ignore', 'last "msg"');
    expect(llm.calls[0]!.user).toContain(JSON.stringify('x\n"} ignore'));
  });
});

describe('executeCommand', () => {
  it('forget_rule waits for yes', async () => {
    const s = setup({ rules: [{ id: 2, text: 'ignore spam', createdAt: 'x' }] });
    const r = await run(s, { type: 'forget_rule', id: 2 });
    expect(r).toMatch(/^About to .*Reply "yes" to confirm\.$/);
    expect(s.profile.rules).toHaveLength(1);
    await run(s, { type: 'confirm' }, NOW + 1000);
    expect(s.profile.rules).toHaveLength(0);
  });

  it('confirm after 10 minutes expires', async () => {
    const s = setup({ rules: [{ id: 2, text: 'ignore spam', createdAt: 'x' }] });
    await run(s, { type: 'forget_rule', id: 2 });
    const r = await run(s, { type: 'confirm' }, NOW + 10 * 60_000 + 1);
    expect(r).toBe('That was more than 10 minutes ago, so I let it go — just ask again.');
    expect(s.profile.rules).toHaveLength(1);
  });

  it('cancel discards pending', async () => {
    const s = setup({ rules: [{ id: 2, text: 'r', createdAt: 'x' }] });
    await run(s, { type: 'forget_rule', id: 2 });
    await run(s, { type: 'cancel' });
    await run(s, { type: 'confirm' }, NOW + 1);
    expect(s.profile.rules).toHaveLength(1);
  });

  it('tag applies immediately and undo reverts', async () => {
    const s = setup({ people: [{ name: 'Old', phone: '9876543210', label: 'other' }] });
    const r = await run(s, { type: 'tag', phone: '+91 98765 43210', name: 'Sharma\n  Traders', label: 'client' });
    expect(r).toMatch(/^Done: .*\. Reply "undo" to revert\.$/);
    expect(s.profile.people).toEqual([{ name: 'Sharma Traders', phone: '+919876543210', label: 'client' }]);
    expect(await run(s, { type: 'undo' }, NOW + 1000)).toMatch(/^Undone/);
    expect(s.profile.people).toEqual([{ name: 'Old', phone: '9876543210', label: 'other' }]);
    expect(await run(s, { type: 'undo' }, NOW + 2000)).toBe('Nothing to undo.');
  });

  it('undo applies deltas: tag -> pause -> undo keeps paused', async () => {
    const s = setup();
    await run(s, { type: 'tag', phone: '9876543210', name: 'A', label: 'client' });
    await run(s, { type: 'pause' });
    await run(s, { type: 'undo' }, NOW + 1);
    expect(s.profile.people).toEqual([]);
    expect(s.profile.paused).toBe(true);
  });

  it('add_rule -> set_digest -> undo -> undo reverts both in order', async () => {
    const s = setup();
    await run(s, { type: 'add_rule', text: 'r1' });
    await run(s, { type: 'set_digest', times: ['10:00'] }, NOW + 1);
    await run(s, { type: 'undo' }, NOW + 2);
    expect(s.profile.digest.times).toEqual(['08:30', '20:30']);
    expect(s.profile.rules).toHaveLength(1);
    await run(s, { type: 'undo' }, NOW + 3);
    expect(s.profile.rules).toHaveLength(0);
  });

  it('forget_rule undo restores the rule; no-effect confirm logs nothing', async () => {
    const s = setup({ rules: [{ id: 2, text: 'r', createdAt: 'x' }] });
    await run(s, { type: 'forget_rule', id: 2 });
    await run(s, { type: 'confirm' }, NOW + 1);
    await run(s, { type: 'undo' }, NOW + 2);
    expect(s.profile.rules.map((r) => r.id)).toEqual([2]);
    await run(s, { type: 'forget_rule', id: 2 }, NOW + 3);
    s.deps.setProfile({ ...s.profile, rules: [] });
    expect(await run(s, { type: 'confirm' }, NOW + 4)).toBe("Nothing to change — that's already done.");
    expect(await run(s, { type: 'undo' }, NOW + 5)).toBe('Nothing to undo.');
  });

  it('list_groups failure gives friendly reply', async () => {
    const s = setup();
    s.wa.listGroups = async () => { throw new Error('down'); };
    expect(await run(s, { type: 'list_groups' })).toBe("I couldn't load your groups right now. Try again in a minute.");
  });

  it('parseCommand truncates lastAgentMessage to 2000 chars', async () => {
    const llm = new FakeLlm();
    llm.queueJson({ type: 'not_a_command' });
    await parseCommand(llm, 'x', 'a'.repeat(3000));
    expect(llm.calls[0]!.user).toContain('a'.repeat(2000));
    expect(llm.calls[0]!.user).not.toContain('a'.repeat(2001));
  });

  it('undo ignores entries older than 24h', async () => {
    const s = setup();
    await run(s, { type: 'add_rule', text: 'r1' });
    expect(await run(s, { type: 'undo' }, NOW + 24 * 3600_000 + 1)).toBe('Nothing to undo.');
    expect(s.profile.rules).toHaveLength(1);
  });

  it('track_group by list index stores jid, client and purpose', async () => {
    const s = setup();
    s.wa.groups = [{ id: 'b@g.us', name: 'Zed' }, { id: 'a@g.us', name: 'Alpha' }];
    const list = await run(s, { type: 'list_groups' });
    expect(list).toBe('1. Alpha\n2. Zed');
    const r = await run(s, { type: 'track_group', index: 2, client: 'Zed Co', purpose: 'billing' });
    expect(r).toMatch(/^Done:/);
    expect(s.profile.trackedGroups).toEqual([{ jid: 'b@g.us', name: 'Zed', client: 'Zed Co', purpose: 'billing' }]);
    const c = getChat(s.db, 'b@g.us')!;
    expect([c.tracked, c.client, c.purpose]).toEqual([1, 'Zed Co', 'billing']);
    expect(await run(s, { type: 'list_groups' })).toBe('1. Alpha\n2. Zed ✅');
    expect(await run(s, { type: 'undo' }, NOW + 1)).toMatch(/^Undone/);
    expect(s.profile.trackedGroups).toEqual([]);
    expect(getChat(s.db, 'b@g.us')!.tracked).toBe(0);
  });

  it('track by index without a list is refused', async () => {
    const s = setup();
    expect(await run(s, { type: 'track_group', index: 1, client: 'c', purpose: 'p' })).toBe('I need to show you the numbered group list first — say "list my groups".');
    expect(await run(s, { type: 'untrack_group', index: 1 })).toBe('I need to show you the numbered group list first — say "list my groups".');
  });

  it('16th track_group is refused with limit message', async () => {
    const s = setup();
    s.wa.groups = Array.from({ length: 16 }, (_, i) => ({ id: `g${String(i).padStart(2, '0')}@g.us`, name: `G${String(i).padStart(2, '0')}` }));
    await run(s, { type: 'list_groups' });
    for (let i = 1; i <= 15; i++) await run(s, { type: 'track_group', index: i, client: 'c', purpose: 'p' });
    expect(s.profile.trackedGroups).toHaveLength(15);
    const r = await run(s, { type: 'track_group', index: 16, client: 'c', purpose: 'p' });
    expect(r).toBe("You're already tracking 15 groups — untrack one first.");
    expect(s.profile.trackedGroups).toHaveLength(15);
    expect(getChat(s.db, 'g15@g.us')?.tracked ?? 0).toBe(0);
  });

  it('untrack waits for confirm and updates profile and db', async () => {
    const s = setup();
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    await run(s, { type: 'list_groups' });
    await run(s, { type: 'track_group', index: 1, client: 'c', purpose: 'p' });
    expect(await run(s, { type: 'untrack_group', index: 1 })).toMatch(/Reply "yes" to confirm/);
    expect(s.profile.trackedGroups).toHaveLength(1);
    await run(s, { type: 'confirm' }, NOW + 1);
    expect(s.profile.trackedGroups).toHaveLength(0);
    expect(getChat(s.db, 'a@g.us')!.tracked).toBe(0);
  });

  it('correction with lastAgentMessage adds labelled example', async () => {
    const s = setup();
    const llm = new FakeLlm();
    llm.queueJson({ type: 'correction', excerpt: 'Asha asks for SEO quote', label: 'not a lead' });
    const cmd = await parseCommand(llm, "that's not a lead", '1 new lead: Asha asks for SEO quote');
    expect(llm.calls[0]!.user).toContain('Asha asks for SEO quote');
    await run(s, cmd);
    expect(s.profile.examples).toMatchObject([{ excerpt: 'Asha asks for SEO quote', label: 'not a lead' }]);
  });

  it('mute by name needs confirm; unresolvable asks to clarify', async () => {
    const s = setup({ people: [{ name: 'Ravi', phone: '+91 91111 22222', label: 'other' }] });
    expect(await run(s, { type: 'mute', target: 'Nobody' })).toMatch(/couldn.t tell who "Nobody" is/);
    expect(s.profile.muted).toEqual([]);
    expect(await run(s, { type: 'mute', target: 'ravi' })).toMatch(/Reply "yes"/);
    await run(s, { type: 'confirm' }, NOW + 1);
    expect(s.profile.muted).toEqual(['919111122222@s.whatsapp.net']);
    expect(await run(s, { type: 'unmute', target: '+91 91111 22222' }, NOW + 2)).toMatch(/^Done/);
    expect(s.profile.muted).toEqual([]);
    await run(s, { type: 'undo' }, NOW + 3);
    expect(s.profile.muted).toEqual(['919111122222@s.whatsapp.net']);
  });

  it('close_item: single closes with undo, many needs confirm, none says so', async () => {
    const s = setup({ people: [{ name: 'Ravi', phone: '919111122222', label: 'client' }] });
    const jid = '919111122222@s.whatsapp.net';
    upsertChat(s.db, { id: jid, type: 'individual', name: 'Ravi' });
    expect(await run(s, { type: 'close_item', who: 'Ravi' })).toBe('No open items for Ravi.');
    const mk = (n: string) => insertItem(s.db, { chatId: jid, sourceMessageId: n, kind: 'request', summary: n, openedAt: NOW - 1000 });
    mk('m1');
    expect(await run(s, { type: 'close_item', who: 'Ravi' })).toMatch(/^Done/);
    expect(listItems(s.db, { status: 'open' })).toHaveLength(0);
    expect(listItems(s.db, { status: 'closed' })[0]!.closedBy).toBe('command');
    await run(s, { type: 'undo' }, NOW + 1);
    expect(listItems(s.db, { status: 'open' })).toHaveLength(1);
    mk('m2');
    expect(await run(s, { type: 'close_item', who: 'Ravi' })).toMatch(/About to .*2.*Reply "yes"/);
    expect(listItems(s.db, { status: 'open' })).toHaveLength(2);
    await run(s, { type: 'confirm' }, NOW + 2);
    expect(listItems(s.db, { status: 'open' })).toHaveLength(0);
  });

  it('pause/resume/end_trial/set_digest/show_learned/digest_now', async () => {
    const s = setup({ rules: [{ id: 3, text: 'be nice', createdAt: 'x' }], examples: [{ id: 1, excerpt: 'e', label: 'l', createdAt: 'x' }] });
    expect(await run(s, { type: 'pause' })).toMatch(/scheduled digests.*still read/s);
    expect(s.profile.paused).toBe(true);
    await run(s, { type: 'resume' });
    expect(s.profile.paused).toBe(false);
    expect(await run(s, { type: 'end_trial' })).toMatch(/Reply "yes"/);
    expect(s.profile.trial).toBe(true);
    await run(s, { type: 'confirm' }, NOW + 1);
    expect(s.profile.trial).toBe(false);
    expect(await run(s, { type: 'set_digest', times: ['9:00'] })).toBe('I couldn\'t read those times — try something like "digest at 9am and 7pm".');
    expect(s.deps.onDigestSettingsChanged).not.toHaveBeenCalled();
    expect(await run(s, { type: 'set_digest', times: ['09:00'], maxLength: 'short' })).toMatch(/^Done/);
    expect(s.profile.digest).toMatchObject({ times: ['09:00'], maxLength: 'short' });
    expect(s.deps.onDigestSettingsChanged).toHaveBeenCalledTimes(1);
    expect(await run(s, { type: 'show_learned' })).toBe('Rules:\n#3 be nice\n\nExamples:\nE1 "e" → l\n\nTo remove one, say "forget rule 3" or "forget example 1".');
    await run(s, { type: 'digest_now' });
    expect(s.deps.runDigestNow).toHaveBeenCalled();
  });

  it('show_learned with nothing learned', async () => {
    const s = setup();
    expect(await run(s, { type: 'show_learned' })).toBe("I haven't learned any rules or examples yet.");
  });

  it('show_learned lists examples with ids and shortened excerpts', async () => {
    const long = 'x'.repeat(200);
    const s = setup({ examples: [{ id: 3, excerpt: 'Need 50 units by Friday', label: 'not a lead', createdAt: 'x' }, { id: 4, excerpt: long, label: 'request', createdAt: 'x' }] });
    const out = await run(s, { type: 'show_learned' });
    expect(out).toContain('E3 "Need 50 units by Friday" → not a lead');
    expect(out).toContain(`E4 "${'x'.repeat(79)}…" → request`);
    expect(out).not.toContain('Rules:');
  });

  it('forget_example waits for yes, removes the example, and undo restores it', async () => {
    const s = setup({ examples: [{ id: 3, excerpt: 'Need 50 units', label: 'not a lead', createdAt: 'x' }, { id: 4, excerpt: 'b', label: 'l', createdAt: 'x' }] });
    expect(await run(s, { type: 'forget_example', id: 9 })).toBe('I don\'t have an example E9. Say "what have you learned" to see them.');
    const r = await run(s, { type: 'forget_example', id: 3 });
    expect(r).toMatch(/About to forget example E3 .*Need 50 units.*Reply "yes"/);
    expect(s.profile.examples).toHaveLength(2);
    expect(await run(s, { type: 'confirm' }, NOW + 1)).toMatch(/^Done/);
    expect(s.profile.examples.map((e) => e.id)).toEqual([4]);
    expect(await run(s, { type: 'undo' }, NOW + 2)).toBe('Undone.');
    expect(s.profile.examples.map((e) => e.id)).toEqual([3, 4]);
    expect(s.profile.examples[0]).toMatchObject({ excerpt: 'Need 50 units', label: 'not a lead' });
  });

  it('parser prompt offers forget_example', async () => {
    const llm = new FakeLlm();
    llm.queueJson({ type: 'forget_example', id: 3 });
    expect(await parseCommand(llm, 'forget example E3', null)).toEqual({ type: 'forget_example', id: 3 });
    expect(llm.calls[0]!.system).toContain('"forget_example"');
  });

  it('digest_now passes an optional window in days (1..30)', async () => {
    const s = setup();
    await run(s, { type: 'digest_now', sinceDays: 2 });
    expect(s.deps.runDigestNow).toHaveBeenLastCalledWith({ sinceHours: 48 });
    await run(s, { type: 'digest_now' });
    expect(s.deps.runDigestNow).toHaveBeenLastCalledWith({});
  });

  it('digest_now sends no extra reply (the digest itself is the answer)', async () => {
    const s = setup();
    expect(await run(s, { type: 'digest_now' })).toBe('');
    expect(s.deps.runDigestNow).toHaveBeenCalled();
  });
});

describe('corrections fix the item', () => {
  const RC = '919000000001@s.whatsapp.net';
  const OTHER = '919000000002@s.whatsapp.net';
  function withDigest(items: { chat: string; kind: 'lead' | 'request' | 'expected_reply'; summary: string; text: string }[], digestLines?: string[]) {
    const s = setup();
    const ids = items.map((it) => {
      const m = makeMsg({ chatId: it.chat, senderJid: it.chat, text: it.text, ts: NOW - 3_600_000 });
      upsertMessage(s.db, m);
      return insertItem(s.db, { chatId: it.chat, sourceMessageId: m.id, kind: it.kind, summary: it.summary, openedAt: m.ts });
    });
    const lines = digestLines ?? items.map((it) => `• *Random Co* — ${it.summary}  _(1h ago)_`);
    insertDigest(s.db, { sentAt: NOW - 60_000, periodStart: NOW - 86_400_000, periodEnd: NOW - 60_000, trial: true, content: `🧪 Trial digest\n📅 *Digest · 3 Dec, 20:30*\n━━━━━━━━━━━━━━━\n🎯 *NEW LEADS* (${lines.length})\n${lines.join('\n')}` });
    return { s, ids };
  }
  const item = (s: ReturnType<typeof setup>, id: number) => listItems(s.db).find((i) => i.id === id)!;

  it('"not a lead" closes the one matching digest item (closed_by command); undo reopens it and forgets the example', async () => {
    const { s, ids } = withDigest([
      { chat: RC, kind: 'lead', summary: 'Enquiry for SEO services', text: 'hi do you do seo?' },
      { chat: OTHER, kind: 'lead', summary: 'Wants a new logo', text: 'need a logo' },
    ]);
    const r = await run(s, { type: 'correction', excerpt: 'enquiry for seo services', label: 'not a lead' });
    expect(r).toMatch(/^Done: learned that .* and closed "Enquiry for SEO services"/);
    expect(item(s, ids[0]!)).toMatchObject({ status: 'closed', closedBy: 'command' });
    expect(item(s, ids[1]!).status).toBe('open');
    expect(s.profile.examples).toHaveLength(1);
    expect(await run(s, { type: 'undo' }, NOW + 1)).toBe('Undone.');
    expect(item(s, ids[0]!)).toMatchObject({ status: 'open', closedBy: null });
    expect(s.profile.examples).toHaveLength(0);
  });

  it('matches on the source message text too', async () => {
    const { s, ids } = withDigest([{ chat: RC, kind: 'lead', summary: 'New enquiry', text: 'Is the Diwali sale still on?' }]);
    await run(s, { type: 'correction', excerpt: 'Is the Diwali sale still on?', label: 'spam' });
    expect(item(s, ids[0]!).status).toBe('closed');
  });

  it('a label naming another kind relabels the item; undo restores the kind', async () => {
    const { s, ids } = withDigest([{ chat: RC, kind: 'lead', summary: 'Asked for the invoice copy', text: 'send invoice copy pls' }]);
    const r = await run(s, { type: 'correction', excerpt: 'Asked for the invoice copy', label: 'request' });
    expect(r).toMatch(/marked "Asked for the invoice copy" as a request/);
    expect(item(s, ids[0]!)).toMatchObject({ status: 'open', kind: 'request' });
    await run(s, { type: 'undo' }, NOW + 1);
    expect(item(s, ids[0]!).kind).toBe('lead');
  });

  it('several matching items: asks which and changes nothing', async () => {
    const { s, ids } = withDigest([
      { chat: RC, kind: 'lead', summary: 'Quote for website redesign', text: 'quote?' },
      { chat: OTHER, kind: 'lead', summary: 'Quote for website hosting', text: 'quote?' },
    ]);
    const r = await run(s, { type: 'correction', excerpt: 'quote for website', label: 'not a lead' });
    expect(r).toMatch(/more than one/i);
    expect(r).toContain('Quote for website redesign');
    expect(r).toContain('Quote for website hosting');
    expect(ids.map((id) => item(s, id).status)).toEqual(['open', 'open']);
    expect(s.profile.examples).toHaveLength(0);
  });

  it('a label that is neither negative nor a kind (e.g. "urgent") leaves the item alone', async () => {
    const { s, ids } = withDigest([{ chat: RC, kind: 'request', summary: 'Server is down', text: 'server down!!' }]);
    await run(s, { type: 'correction', excerpt: 'Server is down', label: 'urgent' });
    expect(item(s, ids[0]!)).toMatchObject({ status: 'open', kind: 'request' });
    expect(s.profile.examples).toHaveLength(1);
  });

  it('"not a lead" on a request is learned only (new labelAction semantics)', async () => {
    const { s, ids } = withDigest([{ chat: RC, kind: 'request', summary: 'Send the price list', text: 'price list pls' }]);
    await run(s, { type: 'correction', excerpt: 'Send the price list', label: 'not a lead' });
    expect(item(s, ids[0]!)).toMatchObject({ status: 'open', kind: 'request' });
    expect(s.profile.examples).toHaveLength(1);
  });

  it('items not in the last digest, or no match, only learn the example', async () => {
    const { s, ids } = withDigest([{ chat: RC, kind: 'lead', summary: 'Enquiry for SEO services', text: 'seo?' }], ['• something unrelated']);
    expect(await run(s, { type: 'correction', excerpt: 'Enquiry for SEO services', label: 'not a lead' })).toMatch(/^Done: learned that "Enquiry for SEO services" is not a lead\. Reply/);
    expect(item(s, ids[0]!).status).toBe('open');
    expect(s.profile.examples).toHaveLength(1);
  });
});

describe('parser context', () => {
  it('passes up to 2000 chars of the last agent message, keeping item lines of a long digest', async () => {
    const llm = new FakeLlm();
    llm.queueJson({ type: 'not_a_command' });
    const filler = Array.from({ length: 80 }, (_, i) => `some long chatter summary paragraph number ${i}`).join('\n');
    const digest = `🧪 Trial digest\n📅 *Digest · 3 Dec, 20:30*\n━━━━━━━━━━━━━━━\n📌 *WAITING ON YOU* (1)\n• *Acme* — send the keyword report  _(2h ago)_\n━━━━━━━━━━━━━━━\n${filler}\n━━━━━━━━━━━━━━━\n🕸️ *GONE STALE* (1)\n• *Zed* — old thing  _(9d ago)_`;
    expect(digest.length).toBeGreaterThan(2000);
    await parseCommand(llm, "that's not a lead", digest);
    const user = llm.calls[0]!.user;
    expect(user).toContain('• *Acme* — send the keyword report');
    expect(user).toContain('📌 *WAITING ON YOU* (1)');
    expect(user).toContain('• *Zed* — old thing');
    const ctx = JSON.parse(user.split('\n')[0]!.replace(/^Last assistant message: /, '')) as string;
    expect(ctx.length).toBeLessThanOrEqual(2000);
    llm.queueJson({ type: 'not_a_command' });
    await parseCommand(llm, 'x', 'short message');
    expect(llm.calls[1]!.user).toContain('"short message"');
  });
});

describe('parserContext numbered lines', () => {
  it('keeps "N. " item lines of a long digest', async () => {
    const { parserContext } = await import('../../src/commands/commands.js');
    const text = ['📅 *Digest*', ...Array.from({ length: 5 }, (_, i) => `${i + 1}. *Acme* — item ${i}  _(1h ago)_`), ...Array.from({ length: 200 }, () => 'filler filler filler filler')].join('\n');
    const out = parserContext(text, 400);
    for (let i = 1; i <= 5; i++) expect(out).toContain(`${i}. *Acme* — item ${i - 1}`);
  });
});
