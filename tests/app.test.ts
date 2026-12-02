import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const jobs: { expr: string; stopped: boolean; opts?: { timezone?: string } }[] = [];
vi.mock('node-cron', () => ({
  default: {
    schedule: (expr: string, _fn: unknown, opts?: { timezone?: string }) => {
      const j = { expr, stopped: false, opts };
      jobs.push(j);
      return { stop: () => { j.stopped = true; }, destroy: () => { j.stopped = true; } };
    },
  },
}));

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pino } from 'pino';
import { openDb } from '../src/db/schema.js';
import { loadConfig } from '../src/config.js';
import { ProfileSchema, saveProfile } from '../src/profile/profile.js';
import { getChat, getMessage, insertItem, listItems, setChatTracking, setEmbedStatus, upsertChat, upsertMessage } from '../src/db/repo.js';
import type { WaEvent } from '../src/ingest/normalize.js';
import { startAppWith, type AppHandle, type ConnectHooks, type WaConnection } from '../src/app.js';
import { FakeLlm, FakeWa, makeMsg } from './fakes.js';
import { INTENT_BANK } from '../src/conversation/intent-bank.js';

const BANK_TEXTS = new Set(INTENT_BANK.flatMap((b) => b.examples.map((e) => e.replace(/\s+/g, ' ').trim().toLowerCase())));
/** LLM calls other than the start-up warm-up of the intent phrase bank. */
const work = (llm: FakeLlm) => llm.calls.filter((c) => !(c.kind === 'embed' && c.user.split('\n').every((t) => BANK_TEXTS.has(t))));

const OWN = '910000000000@s.whatsapp.net';
const OWN_LID = '123456789@lid';
const CLIENT = '911111111111@s.whatsapp.net';

class FakeConn extends FakeWa implements WaConnection {
  ownLid = OWN_LID;
  closed = false;
  async close(): Promise<void> { this.closed = true; }
}

function setup(opts: { profile?: Record<string, unknown>; now?: () => number; watchProfile?: boolean; heartbeat?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'app-'));
  if (opts.profile) saveProfile(join(dataDir, 'profile.yaml'), ProfileSchema.parse(opts.profile));
  const cfg = loadConfig({ DATA_DIR: dataDir, HEARTBEAT_TIME: opts.heartbeat ?? 'off' });
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const wa = new FakeConn();
  const sendSpy = vi.spyOn(wa, 'sendToSelf');
  let emit!: (e: WaEvent) => void;
  let hooks!: ConnectHooks;
  const logger = pino({ level: 'silent' });
  const start = (): Promise<AppHandle> => startAppWith({
    cfg, db, llm, logger, now: opts.now, watchProfile: opts.watchProfile ?? false,
    connectWa: async (onEvent, h) => { emit = onEvent; hooks = h; return wa; },
  });
  return {
    dataDir, cfg, db, llm, wa, sendSpy, start,
    emit: (e: WaEvent) => emit(e),
    historySet: () => hooks.onHistorySet(),
    beforeSend: (id: string) => hooks.onBeforeSend(id),
    decrypt: (fromMe: boolean) => hooks.onDecryptFailure?.({ fromMe, id: `d${Math.random()}`, messageType: 'msg' }),
    self: (text: string, extra: Record<string, unknown> = {}, source?: 'live' | 'offline' | 'history') =>
      emit({ kind: 'message', source, msg: makeMsg({ chatId: OWN, senderJid: OWN, fromMe: true, text, ts: Date.now(), ...extra }) }),
  };
}

let app: AppHandle | null = null;
beforeEach(() => { jobs.length = 0; });
afterEach(async () => { await app?.stop(); app = null; vi.useRealTimers(); });

describe('app', () => {
  it('all replies go to self only', async () => {
    const s = setup();
    app = await s.start();
    await app.idle();
    // onboarding starts exactly once, with the privacy line
    expect(s.wa.sent).toHaveLength(1);
    expect(s.wa.sent[0]).toContain('Everything stays on this server.');

    // echo of our own question is ignored
    s.self(s.wa.sent[0]!, { id: 'sent-1' });
    await app.idle();
    expect(s.wa.sent).toHaveLength(1);
    expect(work(s.llm)).toHaveLength(0);

    // persona onboarding (no persona.md): describe yourself, confirm, no groups to pick; the second via the LID-addressed self-chat
    expect(s.wa.sent[0]).toContain('Tell me about yourself');
    s.llm.queueJson({ about: 'Runs an SEO agency', lead: '', urgent: '', ignore: '' });
    s.llm.queueJson({ rules: [], digest: {} });
    s.llm.queueJson({ people: [] });
    s.self('I run a small SEO agency.');
    await app.idle();
    expect(s.wa.sent.at(-1)).toContain("Here's how I understand you");
    s.self('looks good', { chatId: OWN_LID });
    await app.idle();
    expect(app.getProfile().onboarding).toBe('done');
    expect(app.getProfile().persona).toBe('I run a small SEO agency.');
    expect(s.wa.sent.at(-1)).toBe('All set. I\'m in trial mode — just talk to me normally, and say "help" any time.');

    // a client request is ingested and classified
    const req = makeMsg({ chatId: CLIENT, senderJid: CLIENT, senderName: 'Asha', text: 'Can you send the keyword report by Friday?', ts: Date.now() - 60_000 });
    s.llm.queueJson({ results: [{ messageId: req.id, kind: 'request', summary: 'Send keyword report by Friday' }] });
    s.emit({ kind: 'message', msg: req });
    await app.idle();
    expect(listItems(s.db, { status: 'open' })).toHaveLength(1);

    // digest now
    const before = s.wa.sent.length;
    s.self('digest now');
    await app.idle();
    const digest = s.wa.sent.slice(before).join('\n');
    expect(digest).toContain('🧪 Trial digest');
    expect(digest).toContain('⏳ Still catching up on history.');
    expect(s.wa.sent.at(-1)).toContain('📋 *OTHER REQUESTS* (1)\n1. *911111111111* — Send keyword report by Friday'); // the digest is the reply

    // a question
    s.llm.queueJson({ kind: 'question' });
    s.llm.queueJson({ intent: 'open_items', client: null, sinceDays: null, kinds: [] });
    s.llm.queueText('You owe Asha the keyword report [1].');
    const q = makeMsg({ chatId: OWN, senderJid: OWN, fromMe: true, text: 'what do I owe people?', ts: Date.now() });
    s.emit({ kind: 'message', msg: q });
    await app.idle();
    expect(s.wa.sent.at(-1)).toContain('You owe Asha the keyword report [1].');
    expect(s.wa.sent.at(-1)).toContain('Sources:');

    // "digest now" was a shortcut (no LLM call — the embed calls are the intent bank's, for the question);
    // the understand step saw the digest's numbered items
    expect(s.llm.calls.some((c) => c.kind !== 'embed' && c.user.includes('digest now'))).toBe(false);
    expect(s.llm.calls.some((c) => c.kind === 'embed' && c.user === 'digest now')).toBe(false);
    const understandCalls = s.llm.calls.filter((c) => c.kind === 'json' && c.user.includes('what do I owe people?'));
    expect(understandCalls[0]!.user).toContain('1: "*911111111111* — Send keyword report by Friday');

    // a setting is parsed with the last agent message as context
    s.llm.queueJson({ kind: 'setting' });
    s.llm.queueJson({ type: 'pause' });
    s.self('stop the scheduled digests for now');
    await app.idle();
    expect(s.wa.sent.at(-1)).toContain('Paused scheduled digests.');
    const parseCall = s.llm.calls.filter((c) => c.kind === 'json' && c.user.includes('stop the scheduled digests')).at(-1)!;
    expect(parseCall.user).toContain('Last assistant message: "You owe Asha the keyword report');

    // every send went through sendToSelf; there is no other way to send
    expect(s.wa.sent.length).toBeGreaterThan(0);
    expect(s.sendSpy).toHaveBeenCalledTimes(s.wa.sent.length);
    const sendLike = (o: object): string[] => {
      const names: string[] = [];
      for (let p: object | null = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) names.push(...Object.getOwnPropertyNames(p));
      return names.filter((k) => /send/i.test(k));
    };
    expect(new Set(sendLike(new FakeConn()))).toEqual(new Set(['sendToSelf']));
    expect(Object.getOwnPropertyNames(FakeWa.prototype).filter((k) => /send/i.test(k))).toEqual(['sendToSelf']);

    // self-chat messages are not stored or classified
    expect(getMessage(s.db, q.id)).toBeUndefined();
    expect(getMessage(s.db, req.id)).toBeDefined();
  });

  it('builds the intent phrase bank at startup, before any message', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    await app.idle();
    const embedded = s.llm.calls.filter((c) => c.kind === 'embed').flatMap((c) => c.user.split('\n'));
    expect(embedded.length).toBe(BANK_TEXTS.size);
    expect(work(s.llm)).toHaveLength(0);
  });

  it('self-chat history is neither answered nor stored', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    s.self('old question', { isHistory: true, id: 'H1' }, 'history');
    s.self('old question', { isHistory: true, id: 'H2' }); // no source: treated as history
    await app.idle();
    expect(s.wa.sent).toHaveLength(0);
    expect(work(s.llm)).toHaveLength(0);
    expect(getMessage(s.db, 'H1')).toBeUndefined();
  });

  it('answers a recent self-chat command delivered from the offline queue (upsert append)', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    s.llm.queueJson({ kind: 'setting' });
    s.llm.queueJson({ type: 'pause' });
    s.self('pause', { isHistory: true, id: 'OFF1', ts: Date.now() - 5 * 60_000 }, 'offline');
    await app.idle();
    expect(s.wa.sent).toEqual(['Paused scheduled digests. I still read new messages and answer you here. Say "resume" to start them again.']);
    expect(getMessage(s.db, 'OFF1')).toBeUndefined();
  });

  it('ignores the offline echo of a pre-registered agent message id', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    s.beforeSend('PRE1'); // what the adapter does before every send
    s.self('🧪 Trial digest — …', { isHistory: true, id: 'PRE1' }, 'offline');
    s.self('🧪 Trial digest — …', { id: 'PRE1' }, 'live');
    await app.idle();
    expect(s.wa.sent).toHaveLength(0);
    expect(work(s.llm)).toHaveLength(0);
  });

  it('ignores offline self-chat messages older than an hour', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    s.self('digest now', { isHistory: true, id: 'OLD1', ts: Date.now() - 2 * 3600_000 }, 'offline');
    await app.idle();
    expect(s.wa.sent).toHaveLength(0);
    expect(work(s.llm)).toHaveLength(0);
  });

  it('reads persona.md from the data dir on first start', async () => {
    const s = setup();
    writeFileSync(join(s.dataDir, 'persona.md'), '<!-- template note -->\nI run a small SEO agency for local shops.\n');
    s.llm.queueJson({ about: 'Runs an SEO agency for local shops', lead: '', urgent: '', ignore: '' });
    s.llm.queueJson({ rules: [], digest: {} });
    s.llm.queueJson({ people: [] });
    app = await s.start();
    await app.idle();
    expect(s.wa.sent).toHaveLength(1);
    expect(s.wa.sent[0]).toContain('Everything stays on this server.');
    expect(s.wa.sent[0]).toContain('Runs an SEO agency for local shops');
    expect(app.getProfile().persona).toBe('I run a small SEO agency for local shops.');
    expect(app.getProfile().personaStage).toBe('confirm');
  });

  it('a persona message after onboarding is merged into the profile', async () => {
    const s = setup({ profile: { onboarding: 'done', persona: 'I run an SEO agency.' } });
    app = await s.start();
    // "here is more about me" is a shortcut: no understand call, straight to the persona merge
    s.llm.queueJson({ about: 'Runs an SEO agency', lead: '', urgent: 'Clients whose site is down', ignore: '' });
    s.llm.queueJson({ rules: [], digest: {} });
    s.llm.queueJson({ people: [] });
    s.self('here is more about me: a client whose site is down is urgent');
    await app.idle();
    expect(app.getProfile().definitions.urgent).toBe('Clients whose site is down');
    expect(app.getProfile().persona).toBe('I run an SEO agency.\nhere is more about me: a client whose site is down is urgent');
    expect(s.wa.sent.at(-1)).toMatch(/undo/);
  });

  it('does not start the interview when onboarding is done', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    await app.idle();
    expect(s.wa.sent).toHaveLength(0);
  });

  it('catching-up flag is true until no history set has been seen for 10 minutes', async () => {
    let t = 1_000_000;
    const s = setup({ profile: { onboarding: 'done' }, now: () => t });
    app = await s.start();
    expect(app.isCatchingUp()).toBe(true);
    t += 9 * 60_000;
    s.historySet();
    t += 9 * 60_000;
    expect(app.isCatchingUp()).toBe(true);
    t += 60_001;
    expect(app.isCatchingUp()).toBe(false);
    s.historySet();
    expect(app.isCatchingUp()).toBe(true);
  });

  it('retries pending work every 5 minutes and expires stale items hourly', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const s = setup({ profile: { onboarding: 'done', staleAfterDays: 7 } });
    app = await s.start();
    const m = makeMsg({ text: 'please call back' });
    upsertMessage(s.db, m);
    setEmbedStatus(s.db, m.id, 'pending');
    insertItem(s.db, { chatId: m.chatId, sourceMessageId: m.id, kind: 'request', summary: 'old', openedAt: Date.now() - 30 * 86_400_000 });

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.llm.calls.filter((c) => c.kind === 'embed').map((c) => c.user)).toContain('please call back');
    expect(listItems(s.db, { status: 'stale' })).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(55 * 60_000);
    expect(listItems(s.db, { status: 'stale' })).toHaveLength(1);
  });

  it('reloads the profile on file change, keeps the old one if invalid, reschedules digests', async () => {
    const s = setup({ profile: { onboarding: 'done', about: 'v1', digest: { times: ['08:30'] } }, watchProfile: true });
    app = await s.start();
    const path = join(s.dataDir, 'profile.yaml');
    expect(jobs.filter((j) => !j.stopped).map((j) => j.expr)).toEqual(['30 8 * * *']);

    writeFileSync(path, readFileSync(path, 'utf8').replace('about: v1', 'about: v2').replace('08:30', '09:15'));
    await vi.waitFor(() => expect(app!.getProfile().about).toBe('v2'), { timeout: 3000, interval: 50 });
    expect(jobs.filter((j) => !j.stopped).map((j) => j.expr)).toEqual(['15 9 * * *']);

    writeFileSync(path, 'digest:\n  times: ["not a time"]\n');
    await new Promise((r) => setTimeout(r, 900));
    expect(app.getProfile().about).toBe('v2');
    expect(app.getProfile().digest.times).toEqual(['09:15']);
  });

  it('hand-written profile.trackedGroups is the source of truth for chat tracking (load and reload)', async () => {
    const G = '120363000000000001@g.us';
    const OLD = '120363000000000002@g.us';
    const s = setup({
      profile: { onboarding: 'done', trackedGroups: [{ jid: G, name: 'Sharma SEO', client: 'Sharma Traders', purpose: 'seo' }] },
      watchProfile: true,
    });
    // A chat tracked in the db but not in the profile (e.g. an old hand edit) gets untracked.
    upsertChat(s.db, { id: OLD, type: 'group', name: 'Old' });
    setChatTracking(s.db, OLD, true, 'Old Client', 'web');
    app = await s.start();
    expect(getChat(s.db, G)).toMatchObject({ type: 'group', name: 'Sharma SEO', tracked: 1, client: 'Sharma Traders', purpose: 'seo' });
    expect(getChat(s.db, OLD)).toMatchObject({ tracked: 0, client: null, purpose: null });

    const m = makeMsg({ chatId: G, chatType: 'group', senderJid: CLIENT, text: 'please send the keyword report', ts: Date.now() });
    s.emit({ kind: 'message', msg: m });
    await app.idle();
    // batched (held for the group window), not skipped as an untracked group would be
    const st = () => (s.db.prepare('SELECT classify_status s FROM messages WHERE id = ?').get(m.id) as { s: string }).s;
    expect(st()).toBe('pending');

    const path = join(s.dataDir, 'profile.yaml');
    saveProfile(path, ProfileSchema.parse({ onboarding: 'done', about: 'no groups' }));
    await vi.waitFor(() => expect(app!.getProfile().about).toBe('no groups'), { timeout: 3000, interval: 50 });
    expect(getChat(s.db, G)).toMatchObject({ tracked: 0, client: null, purpose: null });
    const m2 = makeMsg({ chatId: G, chatType: 'group', senderJid: CLIENT, text: 'another request for you', ts: Date.now() });
    s.emit({ kind: 'message', msg: m2 });
    await app.idle();
    expect((s.db.prepare('SELECT classify_status s FROM messages WHERE id = ?').get(m2.id) as { s: string }).s).toBe('skipped');
  });

  it('a digest-settings command reschedules immediately', async () => {
    const s = setup({ profile: { onboarding: 'done', digest: { times: ['08:30'] } } });
    app = await s.start();
    s.llm.queueJson({ kind: 'setting' });
    s.llm.queueJson({ type: 'set_digest', times: ['07:00'] });
    s.self('send digests at 7am');
    await app.idle();
    expect(jobs.filter((j) => !j.stopped).map((j) => j.expr)).toEqual(['0 7 * * *']);
  });

  it('stop closes the connection', async () => {
    const s = setup({ profile: { onboarding: 'done' } });
    app = await s.start();
    await app.stop();
    app = null;
    expect(s.wa.closed).toBe(true);
  });
});

describe('app health', () => {
  it('repeated decrypt failures from the owner\'s phone: reconnect first, then a re-link notice to self', async () => {
    let clock = 1_800_000_000_000;
    const s = setup({ profile: { onboarding: 'done' }, now: () => clock });
    const reconnect = vi.fn();
    (s.wa as unknown as { reconnect: (r: string) => void }).reconnect = reconnect;
    app = await s.start();
    clock += 6 * 60_000; // past the grace period after connecting
    for (let i = 0; i < 3; i++) s.decrypt(true);
    expect(reconnect).toHaveBeenCalledTimes(1);
    clock += 3 * 60_000;
    for (let i = 0; i < 3; i++) s.decrypt(true);
    await app.idle();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.sendSpy.mock.calls.some(([t]) => String(t).includes('re-link me'))).toBe(true);
  });

  it('schedules the daily heartbeat at HEARTBEAT_TIME in the owner\'s timezone', async () => {
    const s = setup({ profile: { onboarding: 'done', timezone: 'Asia/Kolkata' }, heartbeat: '08:00' });
    app = await s.start();
    const hb = jobs.find((j) => j.expr === '0 8 * * *');
    expect(hb).toBeDefined();
    expect(hb!.opts?.timezone).toBe('Asia/Kolkata');
  });
});
