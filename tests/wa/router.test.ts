import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, type Profile } from '../../src/profile/profile.js';
import { isSentByAgent } from '../../src/db/repo.js';
import type { Command } from '../../src/commands/commands.js';
import { createRouter, SORRY_REPLY } from '../../src/wa/router.js';
import { FakeWa, makeMsg } from '../fakes.js';

const SELF = '910000000000@s.whatsapp.net';
const selfMsg = (text: string, extra: Record<string, unknown> = {}) =>
  makeMsg({ chatId: SELF, senderJid: SELF, fromMe: true, text, ...extra });

function setup(opts: { onboarding?: 'pending' | 'done'; cmd?: (t: string) => Command } = {}) {
  const db = openDb(':memory:');
  const wa = new FakeWa();
  let profile: Profile = ProfileSchema.parse({ onboarding: opts.onboarding ?? 'done' });
  const order: string[] = [];
  const interview = {
    start: vi.fn(async () => { order.push('start'); }),
    onAnswer: vi.fn(async (t: string) => { order.push(`answer:${t}`); return 'continue' as const; }),
  };
  const parseCommand = vi.fn(async (t: string, _last: string | null): Promise<Command> =>
    opts.cmd ? opts.cmd(t) : { type: 'not_a_command' });
  const executeCommand = vi.fn(async (c: Command) => (c.type === 'pause' ? '' : `did ${c.type}`));
  const answerQuestion = vi.fn(async (q: string) => `answer to ${q}`);
  const log = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const router = createRouter({
    db, wa, interview, parseCommand, executeCommand, answerQuestion, getProfile: () => profile, log,
  });
  return {
    db, wa, interview, parseCommand, executeCommand, answerQuestion, router, order, log,
    setProfile: (p: Partial<Profile>) => { profile = { ...profile, ...p }; },
  };
}

describe('router', () => {
  it('handles a self-chat message id only once (duplicate deliveries, live + offline replay)', async () => {
    const s = setup();
    const m = selfMsg('what is pending?', { id: 'DUP1' });
    await Promise.all([s.router.onSelfChatMessage(m), s.router.onSelfChatMessage({ ...m })]);
    await s.router.onSelfChatMessage({ ...m });
    expect(s.answerQuestion).toHaveBeenCalledTimes(1);
    expect(s.wa.sent).toHaveLength(1);
    await s.router.onSelfChatMessage(selfMsg('another', { id: 'DUP2' }));
    expect(s.answerQuestion).toHaveBeenCalledTimes(2);
  });

  it('a handled id survives a new router on the same db (restart)', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('hi', { id: 'R1' }));
    const again = createRouter({
      db: s.db, wa: s.wa, interview: s.interview, parseCommand: s.parseCommand, executeCommand: s.executeCommand,
      answerQuestion: s.answerQuestion, getProfile: () => ProfileSchema.parse({ onboarding: 'done' }),
    });
    await again.onSelfChatMessage(selfMsg('hi', { id: 'R1' }));
    expect(s.answerQuestion).toHaveBeenCalledTimes(1);
  });

  it('ignores messages the agent sent itself', async () => {
    const s = setup();
    const id = await s.router.send('🧪 Trial digest — hello');
    expect(isSentByAgent(s.db, id)).toBe(true);
    await s.router.onSelfChatMessage(selfMsg('🧪 Trial digest — hello', { id }));
    expect(s.parseCommand).not.toHaveBeenCalled();
    expect(s.answerQuestion).not.toHaveBeenCalled();
    expect(s.interview.onAnswer).not.toHaveBeenCalled();
    expect(s.wa.sent).toHaveLength(1);
  });

  it('ignores history and empty messages', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('old question', { isHistory: true }));
    await s.router.onSelfChatMessage(selfMsg('', { text: null, mediaType: 'image' }));
    expect(s.parseCommand).not.toHaveBeenCalled();
    expect(s.wa.sent).toHaveLength(0);
  });

  it('routes to interview while onboarding pending', async () => {
    const s = setup({ onboarding: 'pending' });
    const p = s.router.onSelfChatMessage(selfMsg('web agency'));
    await s.router.start();
    await p;
    await s.router.start(); // second start is a no-op
    expect(s.interview.start).toHaveBeenCalledTimes(1);
    expect(s.order).toEqual(['start', 'answer:web agency']);
    expect(s.parseCommand).not.toHaveBeenCalled();
    expect(s.answerQuestion).not.toHaveBeenCalled();
  });

  it('start does not run the interview when onboarding is done', async () => {
    const s = setup();
    await s.router.start();
    expect(s.interview.start).not.toHaveBeenCalled();
  });

  it('command goes to executeCommand, other text to answerQuestion', async () => {
    const s = setup({ cmd: (t) => (t === 'digest now' ? { type: 'digest_now' } : t === 'pause' ? { type: 'pause' } : { type: 'not_a_command' }) });
    await s.router.onSelfChatMessage(selfMsg('digest now'));
    expect(s.executeCommand).toHaveBeenCalledWith({ type: 'digest_now' });
    expect(s.answerQuestion).not.toHaveBeenCalled();
    expect(s.wa.sent).toEqual(['did digest_now']);

    await s.router.onSelfChatMessage(selfMsg('pause'));
    expect(s.wa.sent).toEqual(['did digest_now']); // empty reply is not sent

    await s.router.onSelfChatMessage(selfMsg('what is pending for Sharma?'));
    expect(s.answerQuestion).toHaveBeenCalledWith('what is pending for Sharma?');
    expect(s.wa.sent).toEqual(['did digest_now', 'answer to what is pending for Sharma?']);
    expect(isSentByAgent(s.db, 'sent-1')).toBe(true);
    expect(isSentByAgent(s.db, 'sent-2')).toBe(true);
  });

  it('passes the last agent message to parseCommand', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('first'));
    await s.router.onSelfChatMessage(selfMsg('second'));
    expect(s.parseCommand.mock.calls[0]![1]).toBeNull();
    expect(s.parseCommand.mock.calls[1]![1]).toBe('answer to first');
  });

  it('uses an external lastAgentMessage source when given', async () => {
    const db = openDb(':memory:');
    const parseCommand = vi.fn(async (): Promise<Command> => ({ type: 'not_a_command' }));
    const router = createRouter({
      db, wa: new FakeWa(), interview: { start: vi.fn(), onAnswer: vi.fn() }, parseCommand,
      executeCommand: vi.fn(), answerQuestion: vi.fn(async () => 'x'),
      getProfile: () => ProfileSchema.parse({ onboarding: 'done' }), lastAgentMessage: () => 'digest text',
    });
    await router.onSelfChatMessage(selfMsg('mark 1 done'));
    expect(parseCommand).toHaveBeenCalledWith('mark 1 done', 'digest text');
  });

  it('serializes handling of quick successive messages', async () => {
    const s = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const events: string[] = [];
    s.answerQuestion.mockImplementation(async (q: string) => {
      events.push(`begin:${q}`);
      if (q === 'one') await gate;
      events.push(`end:${q}`);
      return q;
    });
    const p1 = s.router.onSelfChatMessage(selfMsg('one'));
    const p2 = s.router.onSelfChatMessage(selfMsg('two'));
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['begin:one']);
    release();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['begin:one', 'end:one', 'begin:two', 'end:two']);
    expect(s.wa.sent).toEqual(['one', 'two']);
  });

  it('runExclusive shares the serial queue with message handling', async () => {
    const s = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const events: string[] = [];
    s.answerQuestion.mockImplementation(async (q: string) => { events.push(`begin:${q}`); await gate; events.push(`end:${q}`); return q; });
    const p1 = s.router.onSelfChatMessage(selfMsg('one'));
    const p2 = s.router.runExclusive(() => { events.push('reload'); });
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['begin:one']);
    release();
    await Promise.all([p1, p2]);
    expect(events).toEqual(['begin:one', 'end:one', 'reload']);
  });

  it('replies with an apology when handling fails, and keeps going', async () => {
    const s = setup();
    s.answerQuestion.mockRejectedValueOnce(new Error('llm down'));
    await s.router.onSelfChatMessage(selfMsg('boom'));
    expect(s.wa.sent).toEqual([SORRY_REPLY]);
    expect(SORRY_REPLY).toBe('Sorry, something went wrong handling that. Please try again.');
    expect(s.log.error).toHaveBeenCalled();
    await s.router.onSelfChatMessage(selfMsg('next'));
    expect(s.wa.sent).toEqual([SORRY_REPLY, 'answer to next']);
  });

  it('never logs message text at info level', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('secret client details'));
    const infoArgs = JSON.stringify(s.log.info.mock.calls);
    expect(infoArgs).not.toContain('secret client details');
  });
});

describe('router error replies', () => {
  it('says the AI model is unreachable for connection errors, generic sorry otherwise', async () => {
    const { describeFailure, SORRY_REPLY, MODEL_DOWN_REPLY } = await import('../../src/wa/router.js');
    expect(describeFailure(Object.assign(new TypeError('fetch failed'), {}))).toBe(MODEL_DOWN_REPLY);
    expect(describeFailure(new Error('LLM request to /api/chat failed: HTTP 502 {"error":"ollama unreachable"}'))).toBe(MODEL_DOWN_REPLY);
    expect(describeFailure(new Error('LLM request to /api/chat failed: HTTP 504 {"error":"upstream timeout"}'))).toBe(MODEL_DOWN_REPLY);
    expect(describeFailure(new Error('LLM request to /api/chat failed: HTTP 400 bad'))).toBe(SORRY_REPLY);
    const abort = new Error('The operation was aborted due to timeout'); abort.name = 'TimeoutError';
    expect(describeFailure(abort)).toBe(MODEL_DOWN_REPLY);
    expect(describeFailure(new Error('something else'))).toBe(SORRY_REPLY);
  });
});
