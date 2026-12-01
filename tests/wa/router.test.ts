import { describe, it, expect, vi } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, type Profile } from '../../src/profile/profile.js';
import { isSentByAgent } from '../../src/db/repo.js';
import { createRouter, onboardingFlow, MODEL_DOWN_REPLY, SORRY_REPLY } from '../../src/wa/router.js';
import type { NormalizedMessage } from '../../src/types.js';
import { FakeWa, makeMsg } from '../fakes.js';

const SELF = '910000000000@s.whatsapp.net';
const selfMsg = (text: string, extra: Record<string, unknown> = {}) =>
  makeMsg({ chatId: SELF, senderJid: SELF, fromMe: true, text, ...extra });

function setup(opts: { onboarding?: 'pending' | 'done' } = {}) {
  const db = openDb(':memory:');
  const wa = new FakeWa();
  let profile: Profile = ProfileSchema.parse({ onboarding: opts.onboarding ?? 'done' });
  const order: string[] = [];
  const interview = {
    start: vi.fn(async () => { order.push('start'); }),
    onAnswer: vi.fn(async (t: string) => { order.push(`answer:${t}`); return 'continue' as const; }),
  };
  const converse = vi.fn(async (m: NormalizedMessage) => (m.text === 'digest now' ? '' : `answer to ${m.text}`));
  const log = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() };
  const router = createRouter({
    db, wa, interview, converse, getProfile: () => profile, log,
  });
  return {
    db, wa, interview, converse, router, order, log,
    setProfile: (p: Partial<Profile>) => { profile = { ...profile, ...p }; },
  };
}

describe('router', () => {
  it('handles a self-chat message id only once (duplicate deliveries, live + offline replay)', async () => {
    const s = setup();
    const m = selfMsg('what is pending?', { id: 'DUP1' });
    await Promise.all([s.router.onSelfChatMessage(m), s.router.onSelfChatMessage({ ...m })]);
    await s.router.onSelfChatMessage({ ...m });
    expect(s.converse).toHaveBeenCalledTimes(1);
    expect(s.wa.sent).toHaveLength(1);
    await s.router.onSelfChatMessage(selfMsg('another', { id: 'DUP2' }));
    expect(s.converse).toHaveBeenCalledTimes(2);
  });

  it('a handled id survives a new router on the same db (restart)', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('hi', { id: 'R1' }));
    const again = createRouter({
      db: s.db, wa: s.wa, interview: s.interview, converse: s.converse,
      getProfile: () => ProfileSchema.parse({ onboarding: 'done' }),
    });
    await again.onSelfChatMessage(selfMsg('hi', { id: 'R1' }));
    expect(s.converse).toHaveBeenCalledTimes(1);
  });

  it('ignores messages the agent sent itself', async () => {
    const s = setup();
    const id = await s.router.send('🧪 Trial digest — hello');
    expect(isSentByAgent(s.db, id)).toBe(true);
    await s.router.onSelfChatMessage(selfMsg('🧪 Trial digest — hello', { id }));
    expect(s.converse).not.toHaveBeenCalled();
    expect(s.interview.onAnswer).not.toHaveBeenCalled();
    expect(s.wa.sent).toHaveLength(1);
  });

  it('ignores history and empty messages', async () => {
    const s = setup();
    await s.router.onSelfChatMessage(selfMsg('old question', { isHistory: true }));
    await s.router.onSelfChatMessage(selfMsg('', { text: null, mediaType: 'image' }));
    expect(s.converse).not.toHaveBeenCalled();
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
    expect(s.converse).not.toHaveBeenCalled();
  });

  it('start does not run the interview when onboarding is done', async () => {
    const s = setup();
    await s.router.start();
    expect(s.interview.start).not.toHaveBeenCalled();
  });

  it('every message goes to converse; its reply is sent, an empty reply is not', async () => {
    const s = setup();
    const q = selfMsg('what is pending for Sharma?', { quotedId: 'Q1', quotedText: 'digest line' });
    await s.router.onSelfChatMessage(q);
    expect(s.converse).toHaveBeenCalledWith(q);
    expect(s.wa.sent).toEqual(['answer to what is pending for Sharma?']);
    expect(isSentByAgent(s.db, 'sent-1')).toBe(true);

    await s.router.onSelfChatMessage(selfMsg('digest now'));
    expect(s.converse).toHaveBeenCalledTimes(2);
    expect(s.wa.sent).toEqual(['answer to what is pending for Sharma?']); // the digest sends itself
  });

  it('a model transport failure in converse gives the model-down reply', async () => {
    const s = setup();
    s.converse.mockRejectedValueOnce(new TypeError('fetch failed'));
    await s.router.onSelfChatMessage(selfMsg('who owes me money?'));
    expect(s.wa.sent).toEqual([MODEL_DOWN_REPLY]);
  });

  it('serializes handling of quick successive messages', async () => {
    const s = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const events: string[] = [];
    s.converse.mockImplementation(async (m: NormalizedMessage) => {
      const q = m.text!;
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
    s.converse.mockImplementation(async (m: NormalizedMessage) => { const q = m.text!; events.push(`begin:${q}`); await gate; events.push(`end:${q}`); return q; });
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
    s.converse.mockRejectedValueOnce(new Error('llm down'));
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

describe('onboardingFlow', () => {
  const p = (x: Record<string, unknown>) => ProfileSchema.parse(x);
  it('picks the persona flow for a fresh or persona-in-progress profile, else the old interview', () => {
    expect(onboardingFlow(p({ onboarding: 'pending' }))).toBe('persona');
    expect(onboardingFlow(p({ onboarding: 'pending', onboardingStep: 3 }))).toBe('interview');
    expect(onboardingFlow(p({ onboarding: 'pending', onboardingStep: 3, personaStage: 'confirm' }))).toBe('persona');
    expect(onboardingFlow(p({ onboarding: 'done' }))).toBeNull();
  });

  it('routes to the persona flow when given and selected, and runs start once', async () => {
    const db = openDb(':memory:');
    const wa = new FakeWa();
    const profile = ProfileSchema.parse({ onboarding: 'pending' });
    const interview = { start: vi.fn(async () => undefined), onAnswer: vi.fn(async () => 'continue' as const) };
    const persona = { start: vi.fn(async () => undefined), onAnswer: vi.fn(async () => 'continue' as const) };
    const router = createRouter({ db, wa, interview, persona, converse: vi.fn(async () => ''), getProfile: () => profile });
    await router.start();
    await router.onSelfChatMessage(selfMsg('I run a bakery'));
    expect(persona.start).toHaveBeenCalledTimes(1);
    expect(persona.onAnswer).toHaveBeenCalledWith('I run a bakery');
    expect(interview.start).not.toHaveBeenCalled();
    expect(interview.onAnswer).not.toHaveBeenCalled();
  });
});
