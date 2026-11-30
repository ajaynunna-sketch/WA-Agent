import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, loadProfile, saveProfile, type Profile } from '../../src/profile/profile.js';
import { getChat, isSentByAgent, upsertChat } from '../../src/db/repo.js';
import { createInterview, QUESTIONS } from '../../src/onboarding/interview.js';
import { LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm, FakeWa } from '../fakes.js';

function setup(init: Record<string, unknown> = {}) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const wa = new FakeWa();
  const profilePath = join(mkdtempSync(join(tmpdir(), 'onb-')), 'profile.yaml');
  let profile: Profile = ProfileSchema.parse(init);
  saveProfile(profilePath, profile);
  const deps = { db, llm, wa, profilePath, getProfile: () => profile, setProfile: (p: Profile) => { profile = p; } };
  return { db, llm, wa, deps, profilePath, iv: createInterview(deps), get profile() { return profile; } };
}
const DONE = "Setup done. I'm in trial mode — correct me anytime.";

describe('interview', () => {
  it('start sends first question with privacy line', async () => {
    const s = setup();
    await s.iv.start();
    expect(s.wa.sent).toHaveLength(1);
    expect(s.wa.sent[0]).toContain('Everything stays on this server. The person who runs the server can technically access it.');
    expect(s.wa.sent[0]).toContain(QUESTIONS[0]);
    expect(isSentByAgent(s.db, 'sent-1')).toBe(true);
  });

  it('answers advance steps and populate people with labels', async () => {
    const s = setup();
    await s.iv.start();
    s.llm.queueJson({ about: 'I run a web agency.\n  Founder.' });
    expect(await s.iv.onAnswer('web agency, founder')).toBe('continue');
    s.llm.queueJson({ clients: [{ name: 'Sharma Traders', phone: '98765 43210' }] });
    await s.iv.onAnswer('Sharma Traders 98765 43210');
    s.llm.queueJson({ team: [{ name: 'Ravi', phone: '+91 99999 11111' }] });
    await s.iv.onAnswer('Ravi');
    expect(s.profile.about).toBe('I run a web agency. Founder.');
    expect(s.profile.people).toEqual([
      { name: 'Sharma Traders', phone: '+9876543210', label: 'client' },
      { name: 'Ravi', phone: '+919999911111', label: 'team' },
    ]);
    expect(s.profile.onboardingStep).toBe(3);
    expect(loadProfile(s.profilePath).onboardingStep).toBe(3);
    expect(s.llm.calls[0]).toMatchObject({ kind: 'json', priority: 'ask' });
  });

  it('interview resumes at stored step after restart', async () => {
    const s = setup({ onboardingStep: 3 });
    await s.iv.start();
    expect(s.wa.sent[0]).toContain(QUESTIONS[3]);
    expect(s.wa.sent[0]).not.toContain('Everything stays');
  });

  it('skip leaves defaults; failure re-asks once then skips', async () => {
    const s = setup({ onboardingStep: 3 });
    await s.iv.start();
    s.llm.failNext(new LlmFormatError('bad output'));
    await s.iv.onAnswer('blah');
    expect(s.wa.sent.at(-1)).toMatch(/^Sorry, I didn't catch that\./);
    expect(s.wa.sent.at(-1)).toContain(QUESTIONS[3]);
    expect(s.profile.onboardingStep).toBe(3);
    s.llm.queueJson({ nope: 1 });
    await s.iv.onAnswer('blah');
    expect(s.profile.onboardingStep).toBe(4);
    expect(s.profile.definitions.lead).toBe('');
    await s.iv.onAnswer(' SKIP ');
    expect(s.profile.onboardingStep).toBe(5);
  });

  it('model unreachable (transport/HTTP error) keeps the step, says so and logs; never skips the question', async () => {
    const s = setup({ onboardingStep: 3 });
    const logged: unknown[] = [];
    const iv = createInterview({ ...s.deps, log: (_msg: string, err: unknown) => { logged.push(err); } });
    await iv.start();
    const asked = s.wa.sent.length;
    for (let i = 0; i < 3; i++) {
      s.llm.failNext(new Error('LLM request to /api/chat failed: HTTP 502'));
      expect(await iv.onAnswer('anyone asking for a quote')).toBe('continue');
      expect(s.wa.sent.at(-1)).toBe("My model isn't reachable right now — send your answer again in a minute.");
      expect(s.profile.onboardingStep).toBe(3);
    }
    expect(s.wa.sent).toHaveLength(asked + 3);
    expect(logged).toHaveLength(3);
    s.llm.failNext(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    await iv.onAnswer('anyone asking for a quote');
    expect(s.profile.onboardingStep).toBe(3);
    s.llm.queueJson({ definition: 'anyone asking for a quote' });
    await iv.onAnswer('anyone asking for a quote');
    expect(s.profile.onboardingStep).toBe(4);
    expect(s.profile.definitions.lead).toBe('anyone asking for a quote');
  });

  it('group step tracks chosen groups by jid, reusing client name', async () => {
    const s = setup({
      onboardingStep: 8,
      people: [{ name: 'Sharma Traders', phone: '+911', label: 'client' }],
    });
    s.wa.groups = [
      { id: 'g2@g.us', name: 'Zed' },
      { id: 'g1@g.us', name: 'Alpha' },
      { id: 'g3@g.us', name: 'Mid' },
    ];
    await s.iv.start();
    expect(s.wa.sent[0]).toMatch(/1\. Alpha\n2\. Mid\n3\. Zed/);
    s.llm.queueJson({ groups: [{ index: 3, client: 'sharma traders', purpose: 'website' }, { index: 9, client: 'x', purpose: 'y' }] });
    expect(await s.iv.onAnswer('3 sharma traders website')).toBe('done');
    expect(s.profile.trackedGroups).toEqual([{ jid: 'g2@g.us', name: 'Zed', client: 'Sharma Traders', purpose: 'website' }]);
    expect(getChat(s.db, 'g2@g.us')).toMatchObject({ tracked: 1, client: 'Sharma Traders', purpose: 'website' });
  });

  it('over 15 groups tracks the first 15 and says so; listGroups failure continues', async () => {
    const s = setup({ onboardingStep: 8 });
    s.wa.groups = Array.from({ length: 20 }, (_, i) => ({ id: `g${i}@g.us`, name: `G${String(i).padStart(2, '0')}` }));
    await s.iv.start();
    s.llm.queueJson({ groups: Array.from({ length: 17 }, (_, i) => ({ index: i + 1, client: 'C', purpose: 'p' })) });
    await s.iv.onAnswer('lots');
    expect(s.profile.trackedGroups).toHaveLength(15);
    expect(s.wa.sent.some((m) => m.includes('first 15'))).toBe(true);

    const f = setup({ onboardingStep: 8 });
    f.wa.listGroups = async () => { throw new Error('offline'); };
    await f.iv.start();
    expect(f.wa.sent[0]).toBe("I couldn't load your groups — you can do this later with 'list my groups'.");
    expect(f.wa.sent.at(-1)).toBe(DONE);
    expect(f.profile.onboarding).toBe('done');
  });

  it('ignore step resolves muted names to chat JIDs; unresolved names go to the ignore definition and the summary', async () => {
    const s = setup({ onboardingStep: 5, people: [{ name: 'Sharma Traders', phone: '+919876543210', label: 'client' }] });
    s.wa.groups = [{ id: 'g1@g.us', name: 'Family Fun' }, { id: 'g2@g.us', name: 'Work' }];
    upsertChat(s.db, { id: '917777777777@s.whatsapp.net', type: 'individual', name: 'Spam Co' });
    await s.iv.start();
    s.llm.queueJson({
      ignore: 'promotions',
      muted: ['family fun', 'Sharma Traders', 'Spam Co', '+91 90000 00001', 'g2@g.us', 'Nonexistent Club'],
    });
    await s.iv.onAnswer('mute family fun, sharma, spam co, +91 90000 00001, nonexistent club');
    expect(s.profile.muted).toEqual([
      'g1@g.us', '919876543210@s.whatsapp.net', '917777777777@s.whatsapp.net', '919000000001@s.whatsapp.net', 'g2@g.us',
    ]);
    expect(s.profile.definitions.ignore).toContain('promotions');
    expect(s.profile.definitions.ignore).toContain('Nonexistent Club');
    expect(s.wa.sent.some((m) => m.includes('Nonexistent Club') && /couldn't find/i.test(m))).toBe(true);
    // finish: skip the remaining steps and check the summary
    for (let i = 0; i < 3; i++) await s.iv.onAnswer('skip');
    const summary = s.wa.sent.at(-2)!;
    expect(summary).toContain('Muted: Family Fun, Sharma Traders, Spam Co, 919000000001, Work');
    expect(summary).toContain('Nonexistent Club');
  });

  it('finishing sets onboarding done and sends summary', async () => {
    const s = setup({ onboardingStep: 7, about: 'Web agency', people: [{ name: 'A', phone: '+1', label: 'client' }] });
    s.wa.groups = [{ id: 'g1@g.us', name: 'Alpha' }];
    await s.iv.start();
    s.llm.queueJson({ times: ['21:00', '08:00'], maxLength: 'short' });
    await s.iv.onAnswer('8am and 9pm, short');
    s.llm.queueJson({ groups: [{ index: 1, client: 'A', purpose: 'seo' }] });
    expect(await s.iv.onAnswer('1 A seo')).toBe('done');
    expect(s.profile.onboarding).toBe('done');
    expect(s.profile.digest).toMatchObject({ times: ['08:00', '21:00'], maxLength: 'short' });
    const n = s.wa.sent.length;
    expect(s.wa.sent[n - 2]).toContain('Web agency');
    expect(s.wa.sent[n - 2]).toContain('Alpha');
    expect(s.wa.sent[n - 1]).toBe(DONE);
    expect(loadProfile(s.profilePath).onboarding).toBe('done');
  });

  it('does not fuzzy-match client names', async () => {
    const s = setup({ onboardingStep: 8, people: [{ name: 'Raj', phone: '+911', label: 'client' }] });
    s.wa.groups = [{ id: 'a@g.us', name: 'A' }, { id: 'b@g.us', name: 'B' }, { id: 'c@g.us', name: 'C' }];
    await s.iv.start();
    s.llm.queueJson({ groups: [{ index: 3, client: 'Rajesh  Kumar', purpose: 'website' }, { index: 9, client: 'x', purpose: 'y' }] });
    await s.iv.onAnswer('3 Rajesh Kumar website, 9 x');
    expect(s.profile.trackedGroups[0]!.client).toBe('Rajesh Kumar');
    expect(s.wa.sent.some((m) => m.includes('Ignored: 9 (not in the list).'))).toBe(true);
  });

  it('normalizes digest times and reports unreadable ones', async () => {
    const s = setup({ onboardingStep: 7 });
    s.wa.groups = [];
    await s.iv.start();
    s.llm.queueJson({ times: ['8:00', '8.30 pm', 'noon-ish'] });
    await s.iv.onAnswer('x');
    expect(s.profile.digest.times).toEqual(['08:00', '20:30']);
    expect(s.wa.sent.some((m) => m.includes('noon-ish'))).toBe(true);
  });

  it('sends nothing after done; failed final send is retried on start', async () => {
    const s = setup({ onboardingStep: 8 });
    s.wa.groups = [{ id: 'g@g.us', name: 'G' }];
    await s.iv.start();
    s.llm.queueJson({ groups: [] });
    await s.iv.onAnswer('none');
    const n = s.wa.sent.length;
    expect(await s.iv.onAnswer('hello')).toBe('done');
    await s.iv.start();
    expect(s.wa.sent).toHaveLength(n);

    const f = setup({ onboardingStep: 9 });
    const real = f.wa.sendToSelf.bind(f.wa);
    f.wa.sendToSelf = async () => { throw new Error('down'); };
    await expect(f.iv.start()).rejects.toThrow();
    expect(f.profile.onboarding).toBe('pending');
    f.wa.sendToSelf = real;
    await f.iv.start();
    expect(f.profile.onboarding).toBe('done');
    expect(f.wa.sent.at(-1)).toBe(DONE);
  });

  it('expected-questions step is idempotent on re-ask', async () => {
    const s = setup({ onboardingStep: 6, about: 'Agency' });
    s.wa.groups = [];
    await s.iv.start();
    s.llm.queueJson({ questions: 'pending tasks' });
    await s.iv.onAnswer('a');
    const once = s.profile.about;
    commitBack(s);
    s.llm.queueJson({ questions: 'pending tasks' });
    await s.iv.onAnswer('a');
    expect(s.profile.about).toBe(once);
    expect(once).toBe('Agency Expected questions: pending tasks');
  });
});

function commitBack(s: ReturnType<typeof setup>): void {
  s.deps.setProfile({ ...s.profile, onboardingStep: 6 });
}
