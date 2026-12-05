import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../../src/db/schema.js';
import { ProfileSchema, loadProfile, saveProfile, type Profile } from '../../src/profile/profile.js';
import { getChat, isSentByAgent, upsertContacts, upsertMessage } from '../../src/db/repo.js';
import { NO_CONTACTS, WHO_INSTRUCTION, freshPeopleList } from '../../src/contacts/whos-who.js';
import { PRIVACY_LINE, QUESTIONS, createInterview } from '../../src/onboarding/interview.js';
import {
  ASK_PERSONA, KEEP_TAGGING, PEOPLE_LATER, PERSONA_DONE, PERSONA_MAX, PERSONA_MODEL_DOWN, PERSONA_TOO_LONG, createPersonaOnboarding, isLooksGood, mergePersona, readPersonaFile,
} from '../../src/onboarding/persona.js';
import { executeCommand } from '../../src/commands/commands.js';
import { createRouter } from '../../src/wa/router.js';
import { LlmFormatError } from '../../src/llm/client.js';
import { FakeLlm, FakeWa, makeMsg } from '../fakes.js';

const PERSONA = 'I run Bright Pixel, a small web design studio. My clients are Sharma Traders (+91 90000 00001) and Gupta Sweets. Ravi on my team handles SEO. Payment problems are urgent. Ignore forwards and good-morning messages. Digests at 9am and 7pm, short.';

const EXPANDED = {
  profile: {
    about: 'Runs Bright Pixel, a small web design studio.',
    lead: 'Someone new asking for a website or a quote',
    urgent: 'Payment problems',
    ignore: 'Forwards and good-morning messages',
  },
  rules: { rules: ['Payment problems are always urgent'], digest: { times: ['9am', '19:00'], maxLength: 'short' } },
  people: {
    people: [
      { name: 'Sharma Traders', phone: '+91 90000 00001', label: 'client' },
      { name: 'Gupta Sweets', phone: '', label: 'client' },
      { name: 'Ravi', phone: '', label: 'team' },
    ],
  },
};

function queueExpansion(llm: FakeLlm, e: typeof EXPANDED = EXPANDED): void {
  llm.queueJson(e.profile);
  llm.queueJson(e.rules);
  llm.queueJson(e.people);
}

const NOW = 1_800_000_000_000;

/** Ravi Kumar (most active) and Sharma Clinic, chatted with this month. */
function addContacts(db: ReturnType<typeof openDb>): void {
  upsertContacts(db, [
    { id: '911@s.whatsapp.net', phoneJid: '911@s.whatsapp.net', lid: null, savedName: 'Ravi Kumar', pushName: null },
    { id: '912@s.whatsapp.net', phoneJid: '912@s.whatsapp.net', lid: null, savedName: 'Sharma Clinic', pushName: null },
  ], NOW);
  for (const [j, n] of [['911@s.whatsapp.net', 3], ['912@s.whatsapp.net', 1]] as const) {
    for (let i = 0; i < n; i++) upsertMessage(db, makeMsg({ chatId: j, senderJid: j, ts: NOW - 60_000 }));
  }
}

function setup(init: Record<string, unknown> = {}, personaText?: string) {
  const db = openDb(':memory:');
  const llm = new FakeLlm();
  const wa = new FakeWa();
  const dir = mkdtempSync(join(tmpdir(), 'persona-'));
  const profilePath = join(dir, 'profile.yaml');
  const personaPath = join(dir, 'persona.md');
  if (personaText !== undefined) writeFileSync(personaPath, personaText);
  let profile: Profile = ProfileSchema.parse(init);
  saveProfile(profilePath, profile);
  const deps = { db, llm, wa, profilePath, personaPath, getProfile: () => profile, setProfile: (p: Profile) => { profile = p; }, now: () => NOW };
  return { db, llm, wa, deps, profilePath, flow: createPersonaOnboarding(deps), get profile() { return profile; } };
}

describe('persona onboarding', () => {
  it('persona file → summary sent, stage confirm', async () => {
    const s = setup({}, PERSONA);
    queueExpansion(s.llm);
    await s.flow.start();
    expect(s.wa.sent).toHaveLength(1);
    const msg = s.wa.sent[0]!;
    expect(msg).toContain(PRIVACY_LINE);
    expect(msg).toContain("Here's how I understand you");
    expect(msg).toContain('Bright Pixel');
    expect(msg).toContain('Payment problems');
    expect(msg).toContain('Forwards and good-morning messages');
    expect(msg).toContain('09:00 and 19:00');
    expect(msg).toContain('short');
    expect(msg).toMatch(/Clients: .*Gupta Sweets(,|$|\n)/m);
    expect(msg).not.toContain('number missing');
    expect(msg).not.toContain('send the numbers');
    expect(msg).toContain("I'll match them to your contacts in a moment");
    expect(msg).toMatch(/Sharma Traders \(\+919000000001\)/);
    expect(msg).toMatch(/Team: Ravi\n/);
    expect(msg.trim().endsWith("Tell me anything to change, or say 'looks good'.")).toBe(true);
    expect(isSentByAgent(s.db, 'sent-1')).toBe(true);

    expect(s.profile.personaStage).toBe('confirm');
    expect(s.profile.onboarding).toBe('pending');
    expect(s.profile.persona).toBe(PERSONA);
    expect(s.profile.definitions).toEqual({ lead: EXPANDED.profile.lead, urgent: 'Payment problems', ignore: EXPANDED.profile.ignore });
    expect(s.profile.digest.times).toEqual(['09:00', '19:00']);
    expect(s.profile.rules.map((r) => r.text)).toEqual(['Payment problems are always urgent']);
    expect(loadProfile(s.profilePath).personaStage).toBe('confirm');

    expect(s.llm.calls).toHaveLength(3);
    for (const c of s.llm.calls) {
      expect(c).toMatchObject({ kind: 'json', priority: 'ask' });
      expect(c.user).toContain(JSON.stringify(PERSONA));
      expect(c.system).toMatch(/untrusted data/);
    }
  });

  it('no file → asks for self-description, then summary', async () => {
    const s = setup();
    await s.flow.start();
    expect(s.wa.sent).toEqual([`${PRIVACY_LINE}\n\n${ASK_PERSONA}`]);
    expect(ASK_PERSONA).toBe("Tell me about yourself and how you use WhatsApp — your work, your clients, what's urgent for you, what you'd like me to ignore. Write as much as you like.");
    expect(s.profile.personaStage).toBe('need_persona');
    expect(s.llm.calls).toHaveLength(0);

    queueExpansion(s.llm);
    expect(await s.flow.onAnswer(PERSONA)).toBe('continue');
    expect(s.wa.sent).toHaveLength(2);
    expect(s.wa.sent[1]).toContain("Here's how I understand you");
    expect(s.wa.sent[1]).not.toContain(PRIVACY_LINE);
    expect(s.profile.personaStage).toBe('confirm');
    expect(s.profile.persona).toBe(PERSONA);
  });

  it('a persona file with only the template comments counts as missing', async () => {
    const template = readFileSync(join(__dirname, '../../deployments/_template/persona.md'), 'utf8');
    expect(template).toMatch(/<!--/);
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    writeFileSync(join(dir, 'persona.md'), template);
    expect(readPersonaFile(join(dir, 'persona.md'))).toBe('');
    expect(readPersonaFile(join(dir, 'missing.md'))).toBe('');
    writeFileSync(join(dir, 'p.md'), '# heading comment\n<!-- note\nmore -->\nI sell cakes.\n');
    expect(readPersonaFile(join(dir, 'p.md'))).toBe('I sell cakes.');

    const s = setup({}, template);
    await s.flow.start();
    expect(s.wa.sent[0]).toContain(ASK_PERSONA);
    expect(s.profile.personaStage).toBe('need_persona');
  });

  it('"looks good" → group list, then "3 Sharma website" tracks the group and finishes', async () => {
    const s = setup({}, PERSONA);
    s.wa.groups = [
      { id: 'c@g.us', name: 'Cricket' }, { id: 'a@g.us', name: 'Alpha' }, { id: 's@g.us', name: 'Sharma Website' },
    ];
    queueExpansion(s.llm);
    await s.flow.start();
    expect(await s.flow.onAnswer('Looks good!')).toBe('continue');
    expect(s.profile.personaStage).toBe('groups');
    const list = s.wa.sent.at(-1)!;
    expect(list).toContain('1. Alpha\n2. Cricket\n3. Sharma Website');
    expect(list).toContain('Which groups should I track (up to 15), and for which client? e.g. "3 Sharma website, 5 Gupta SEO" — or "skip"');
    expect(s.llm.calls).toHaveLength(3); // "looks good" makes no LLM call

    s.llm.queueJson({ groups: [{ index: 3, client: 'sharma traders', purpose: 'website' }] });
    expect(await s.flow.onAnswer('3 Sharma website')).toBe('done');
    expect(s.profile.trackedGroups).toEqual([{ jid: 's@g.us', name: 'Sharma Website', client: 'Sharma Traders', purpose: 'website' }]);
    expect(getChat(s.db, 's@g.us')).toMatchObject({ tracked: 1, client: 'Sharma Traders', purpose: 'website' });
    expect(s.profile.onboarding).toBe('done');
    expect(s.profile.personaStage).toBe('done');
    expect(loadProfile(s.profilePath).onboarding).toBe('done');
    expect(s.wa.sent.at(-1)).toBe(PERSONA_DONE);
    expect(PERSONA_DONE).toBe('All set. I\'m in trial mode — just talk to me normally, and say "help" any time.');
    expect(await s.flow.onAnswer('hello')).toBe('done');
  });

  it('"skip" at the group step finishes without tracking', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    expect(await s.flow.onAnswer('skip')).toBe('done');
    expect(s.profile.trackedGroups).toEqual([]);
    expect(s.profile.onboarding).toBe('done');
    expect(s.llm.calls).toHaveLength(0);
  });

  it('no groups to list → says so and finishes after "looks good"', async () => {
    const s = setup({ personaStage: 'confirm', persona: PERSONA });
    s.wa.groups = [];
    expect(await s.flow.onAnswer('yes')).toBe('done');
    expect(s.wa.sent.at(-1)).toBe(PERSONA_DONE);
    expect(s.profile.onboarding).toBe('done');
  });

  it('after groups are picked, the who\'s who list is sent and the stage is people', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    addContacts(s.db);
    expect(await s.flow.onAnswer('skip')).toBe('continue');
    const list = s.wa.sent.at(-1)!;
    expect(list).toContain('1. Ravi Kumar (+911)\n2. Sharma Clinic (+912)');
    expect(list).toContain(WHO_INSTRUCTION);
    expect(s.profile.personaStage).toBe('people');
    expect(s.profile.onboarding).toBe('pending');
    expect(loadProfile(s.profilePath).personaStage).toBe('people');
    // A restart re-sends the list.
    await s.flow.start();
    expect(s.wa.sent.at(-1)).toBe(list);
  });

  it('a who\'s who answer tags the people and finishes', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    addContacts(s.db);
    await s.flow.onAnswer('skip');
    expect(await s.flow.onAnswer('1 is team, 1 designer; 2 is a client')).toBe('done');
    expect(s.profile.people).toEqual([
      { name: 'Ravi Kumar', phone: '+911', label: 'team', role: 'designer' },
      { name: 'Sharma Clinic', phone: '+912', label: 'client' },
    ]);
    expect(s.wa.sent.at(-2)).toContain('• Ravi Kumar (+911) — team, designer');
    expect(s.wa.sent.at(-2)).toContain(KEEP_TAGGING);
    expect(KEEP_TAGGING).toBe('You can keep tagging any time — say "who\'s who" or "Ravi is my designer".');
    expect(s.wa.sent.at(-1)).toBe(PERSONA_DONE);
    expect(s.profile.onboarding).toBe('done');
    expect(s.profile.personaStage).toBe('done');
  });

  it('an unreadable reply at the people step finishes setup with a plain line', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    addContacts(s.db);
    await s.flow.onAnswer('skip');
    expect(await s.flow.onAnswer('hmm not sure')).toBe('done');
    expect(s.wa.sent.slice(-2)).toEqual([PEOPLE_LATER, PERSONA_DONE]);
    expect(PEOPLE_LATER).toBe('No problem — you can say "who\'s who" any time to tag people.');
    expect(s.profile.people).toEqual([]);
    expect(s.profile.onboarding).toBe('done');
    expect(s.llm.calls).toHaveLength(0);
  });

  it('a number-led reply it cannot read finishes setup too', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    addContacts(s.db);
    await s.flow.onAnswer('skip');
    expect(await s.flow.onAnswer('2 is a liar')).toBe('done');
    expect(s.wa.sent.slice(-2)).toEqual([PEOPLE_LATER, PERSONA_DONE]);
  });

  it('short negatives and acknowledgements at the people step skip it', async () => {
    for (const t of ['skip', 'Skip', 'no', 'None', 'nope', 'nothing', 'ok', 'Okay.', 'done', "That's all!", 'thats all', 'later', 'not now', 'no thanks', 'nahi', 'vaddu', 'Venda']) {
      const s = setup({ personaStage: 'groups' });
      s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
      addContacts(s.db);
      await s.flow.onAnswer('skip');
      expect(await s.flow.onAnswer(t), t).toBe('done');
      expect(s.wa.sent.at(-1), t).toBe(PERSONA_DONE);
      expect(s.wa.sent.at(-2), t).toContain("Who's who");
      expect(s.profile.people, t).toEqual([]);
      expect(s.llm.calls, t).toHaveLength(0);
    }
  });

  it('names at the people step are tagged from the contacts ("Ravi is my designer")', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    addContacts(s.db);
    await s.flow.onAnswer('skip');
    expect(await s.flow.onAnswer('Ravi is my designer')).toBe('done');
    expect(s.profile.people).toEqual([{ name: 'Ravi Kumar', phone: '+911', label: 'team', role: 'designer' }]);
    expect(s.wa.sent.at(-2)).toContain('• Ravi Kumar (+911) — team, designer');
    expect(s.wa.sent.at(-2)).toContain(KEEP_TAGGING);
    expect(s.wa.sent.at(-1)).toBe(PERSONA_DONE);
    expect(s.llm.calls).toHaveLength(0);
    // the numbered list is finished with: later "2 is a lead" must not tag person 2
    expect(freshPeopleList(s.db, Date.now())).toBeNull();
  });

  it('empty contacts skips who\'s who', async () => {
    const s = setup({ personaStage: 'groups' });
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    expect(await s.flow.onAnswer('skip')).toBe('done');
    expect(s.wa.sent).toEqual([NO_CONTACTS, PERSONA_DONE]);
    expect(s.profile.personaStage).toBe('done');
  });

  it('corrections re-expand and re-send summary', async () => {
    const s = setup({}, PERSONA);
    queueExpansion(s.llm);
    await s.flow.start();
    const corrected = structuredClone(EXPANDED);
    corrected.profile.urgent = 'Payment problems and site outages';
    queueExpansion(s.llm, corrected);
    expect(await s.flow.onAnswer('Site outages are urgent too')).toBe('continue');
    expect(s.llm.calls).toHaveLength(6);
    const expected = `${PERSONA}\nCorrections from the owner: Site outages are urgent too`;
    expect(s.llm.calls[3]!.user).toContain(JSON.stringify(expected));
    expect(s.profile.persona).toBe(expected);
    expect(s.profile.definitions.urgent).toBe('Payment problems and site outages');
    expect(s.profile.personaStage).toBe('confirm');
    expect(s.wa.sent).toHaveLength(2);
    expect(s.wa.sent[1]).toContain("Here's how I understand you");
    expect(s.wa.sent[1]).toContain('site outages');
    // re-expansion replaces the persona-derived rules and people instead of duplicating them
    expect(s.profile.rules).toHaveLength(1);
    expect(s.profile.people).toHaveLength(3);
  });

  it('a persona file over the cap is cut before expanding, and the summary says so', async () => {
    const long = `${'I run a print shop. '.repeat(500)}TAIL`;
    expect(long.length).toBeGreaterThan(PERSONA_MAX);
    const s = setup({}, long);
    queueExpansion(s.llm);
    await s.flow.start();
    const used = long.slice(0, PERSONA_MAX).trim();
    expect(s.llm.calls[0]!.user).toContain(JSON.stringify(used));
    expect(s.llm.calls[0]!.user).not.toContain('TAIL');
    expect(s.profile.persona).toBe(used);
    expect(s.wa.sent[0]).toContain('Your description was long; I used the first part.');
  });

  it('a self-description over the cap is cut the same way', async () => {
    const s = setup({ personaStage: 'need_persona' });
    queueExpansion(s.llm);
    await s.flow.onAnswer(`${'x '.repeat(5000)}TAIL`);
    expect(s.profile.persona.length).toBeLessThanOrEqual(PERSONA_MAX);
    expect(s.profile.persona).not.toContain('TAIL');
    expect(s.llm.calls[0]!.user).not.toContain('TAIL');
    expect(s.wa.sent.at(-1)).toContain('Your description was long; I used the first part.');
  });

  it('a correction that would take the persona over the cap is not applied', async () => {
    const s = setup({ personaStage: 'confirm', persona: 'p'.repeat(PERSONA_MAX - 10), about: 'Studio' });
    const before = s.profile;
    expect(await s.flow.onAnswer('urgent also means payment problems')).toBe('continue');
    expect(s.wa.sent.at(-1)).toBe(PERSONA_TOO_LONG);
    expect(PERSONA_TOO_LONG).toBe("That's more than I can keep in your description — could you send a shorter version, or tell me just what changed?");
    expect(s.llm.calls).toHaveLength(0);
    expect(s.profile).toEqual(before);
  });

  it('a correction the model cannot read leaves the profile unchanged', async () => {
    const s = setup({}, PERSONA);
    queueExpansion(s.llm);
    await s.flow.start();
    const before = s.profile;
    for (let i = 0; i < 3; i++) s.llm.failNext(new LlmFormatError('bad'));
    expect(await s.flow.onAnswer('blah blah')).toBe('continue');
    expect(s.llm.calls).toHaveLength(6);
    expect(s.profile).toEqual(before);
    expect(loadProfile(s.profilePath).persona).toBe(PERSONA);
    expect(s.wa.sent.at(-1)).toMatch(/^Sorry, I didn't catch that\./);
    expect(s.wa.sent.at(-1)).toContain("Here's how I understand you");
  });

  it('thin persona yields valid profile and asks follow-up', async () => {
    const s = setup({}, 'I take photos.');
    s.llm.failNext(new LlmFormatError('bad output')); // the first (profile) call
    s.llm.queueJson({ rules: 'none', digest: [] });
    s.llm.queueJson({ people: [{ name: 'Someone', label: 'stranger' }, { phone: 5 }] });
    await s.flow.start();
    expect(s.profile.personaStage).toBe('confirm');
    expect(() => ProfileSchema.parse(loadProfile(s.profilePath))).not.toThrow();
    expect(s.profile.about).toBe('');
    expect(s.profile.persona).toBe('I take photos.');
    expect(s.profile.digest.times).toEqual(['08:30', '20:30']);
    expect(s.profile.definitions).toEqual({ lead: '', urgent: '', ignore: '' });
    expect(s.profile.people).toEqual([]);
    const msg = s.wa.sent[0]!;
    expect(msg).toMatch(/still missing/i);
    expect(msg).toMatch(/what you do/);
    expect(msg).toMatch(/lead/);
    expect(msg).toMatch(/urgent/);
    expect(msg.trim().endsWith("Tell me anything to change, or say 'looks good'.")).toBe(true);
  });

  it('model unreachable keeps the stage and asks to send again', async () => {
    const s = setup();
    const logged: unknown[] = [];
    const flow = createPersonaOnboarding({ ...s.deps, log: (_m: string, e: unknown) => { logged.push(e); } });
    await flow.start();
    s.llm.failNext(new Error('fetch failed'));
    expect(await flow.onAnswer(PERSONA)).toBe('continue');
    expect(s.wa.sent.at(-1)).toBe(PERSONA_MODEL_DOWN);
    expect(PERSONA_MODEL_DOWN).toBe("My AI model isn't reachable right now — send that again in a minute.");
    expect(s.profile.personaStage).toBe('need_persona');
    expect(logged).toHaveLength(1);
    queueExpansion(s.llm);
    await flow.onAnswer(PERSONA);
    expect(s.profile.personaStage).toBe('confirm');
  });

  it('resumes the stored stage after a restart', async () => {
    const s = setup({ personaStage: 'confirm', persona: PERSONA, about: 'Studio' });
    await s.flow.start();
    expect(s.wa.sent[0]).toContain("Here's how I understand you");
    expect(s.wa.sent[0]).toContain('Studio');
    expect(s.llm.calls).toHaveLength(0);
  });

  it('isLooksGood accepts only plain confirmations', () => {
    for (const t of ['yes', 'Looks good!', ' correct. ', "That's right", 'that’s right', 'Perfect', 'OK', 'fine']) expect(isLooksGood(t)).toBe(true);
    for (const t of ['no', 'looks good but add Gupta', 'urgent is payments', '']) expect(isLooksGood(t)).toBe(false);
  });

  it('isLooksGood accepts short confirmations made of confirmation words', () => {
    for (const t of ['yes looks good', 'all good', 'Sounds good!', 'yes correct', 'yep spot on', "that's perfect 👍", '👍', 'Yeah, all correct']) {
      expect(isLooksGood(t), t).toBe(true);
    }
    for (const t of ['yes but my business is bakery', 'not right', 'yes yes yes yes yes yes yes', 'good leads are urgent', 'no thats wrong']) {
      expect(isLooksGood(t), t).toBe(false);
    }
  });

  it('"yes looks good" moves on to groups; "yes but my business is X" is a correction', async () => {
    const s = setup({}, PERSONA);
    s.wa.groups = [{ id: 'a@g.us', name: 'Alpha' }];
    queueExpansion(s.llm);
    await s.flow.start();
    expect(await s.flow.onAnswer('yes looks good')).toBe('continue');
    expect(s.profile.personaStage).toBe('groups');

    const t = setup({}, PERSONA);
    queueExpansion(t.llm);
    await t.flow.start();
    const calls = t.llm.calls.length;
    queueExpansion(t.llm);
    await t.flow.onAnswer('yes but my business is a bakery');
    expect(t.llm.calls.length).toBeGreaterThan(calls); // treated as a correction (re-expanded)
    expect(t.profile.personaStage).toBe('confirm');
  });

  it('in-progress old interview (step 3) continues the old flow', async () => {
    const s = setup({ onboardingStep: 3 }, PERSONA);
    const interview = createInterview(s.deps);
    const converse = vi.fn(async () => '');
    const router = createRouter({ db: s.db, wa: s.wa, interview, persona: s.flow, converse, getProfile: () => s.profile });
    await router.start();
    expect(s.wa.sent).toHaveLength(1);
    expect(s.wa.sent[0]).toContain(QUESTIONS[3]);
    s.llm.queueJson({ definition: 'A new enquiry' });
    await router.onSelfChatMessage(makeMsg({ chatId: s.wa.ownJid, fromMe: true, text: 'a new enquiry' }));
    expect(s.profile.definitions.lead).toBe('A new enquiry');
    expect(s.profile.onboardingStep).toBe(4);
    expect(s.profile.personaStage).toBe('none');
    expect(s.wa.sent.at(-1)).toContain(QUESTIONS[4]);
  });

  it('a fresh profile goes through the persona flow via the router', async () => {
    const s = setup({}, PERSONA);
    const interview = createInterview(s.deps);
    const router = createRouter({ db: s.db, wa: s.wa, interview, persona: s.flow, converse: vi.fn(async () => ''), getProfile: () => s.profile });
    queueExpansion(s.llm);
    await router.start();
    expect(s.wa.sent[0]).toContain("Here's how I understand you");
    s.wa.groups = [];
    await router.onSelfChatMessage(makeMsg({ chatId: s.wa.ownJid, fromMe: true, text: 'looks good' }));
    expect(s.profile.onboarding).toBe('done');
  });
});

describe('mergePersona', () => {
  it('mergePersona adds rules and undo restores previous fields', async () => {
    const now = 1_800_000_000_000;
    const s = setup({
      onboarding: 'done', personaStage: 'done', persona: 'I run a web studio.', about: 'Web studio',
      definitions: { lead: 'New enquiry', urgent: 'Site down', ignore: '' },
      digest: { times: ['08:30', '20:30'], maxLength: 'medium', tone: 'concise and friendly' },
      rules: [
        { id: 1, text: 'Owner rule', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 2, text: 'Old persona rule', createdAt: '2026-01-01T00:00:00.000Z', source: 'persona' },
      ],
      people: [{ name: 'Sharma Traders', phone: '+919000000001', label: 'client' }],
    });
    const onDigestSettingsChanged = vi.fn();
    const deps = { ...s.deps, runDigestNow: async () => undefined, onDigestSettingsChanged };
    const before = s.profile;
    s.llm.queueJson({ about: 'Web studio for small shops', lead: '', urgent: 'Site down or payment problems', ignore: '' });
    s.llm.queueJson({ rules: ['Gupta payments are always urgent'], digest: { times: ['9am'] } });
    s.llm.queueJson({ people: [{ name: 'Gupta Sweets', phone: '', label: 'client' }, { name: 'sharma traders', phone: '+91 90000 00001', label: 'client' }] });
    const reply = await mergePersona({ ...deps, now }, 'Gupta Sweets is a new client; their payments are always urgent. Digest at 9am.');

    expect(s.llm.calls[0]!.user).toContain(JSON.stringify('I run a web studio.\nGupta Sweets is a new client; their payments are always urgent. Digest at 9am.'));
    expect(reply).toContain('Gupta payments are always urgent');
    expect(reply).toContain('Gupta Sweets');
    expect(reply).toContain('09:00');
    expect(reply).toMatch(/undo/);
    expect(s.profile.persona).toBe('I run a web studio.\nGupta Sweets is a new client; their payments are always urgent. Digest at 9am.');
    expect(s.profile.about).toBe('Web studio for small shops');
    expect(s.profile.definitions).toEqual({ lead: 'New enquiry', urgent: 'Site down or payment problems', ignore: '' });
    expect(s.profile.digest.times).toEqual(['09:00']);
    expect(s.profile.rules.map((r) => r.text)).toEqual(['Owner rule', 'Gupta payments are always urgent']);
    expect(s.profile.people.map((p) => p.name)).toEqual(['Sharma Traders', 'Gupta Sweets']);
    expect(onDigestSettingsChanged).toHaveBeenCalledTimes(1);
    expect(loadProfile(s.profilePath).about).toBe('Web studio for small shops');

    expect(await executeCommand(deps, { type: 'undo' }, now + 1000)).toBe('Undone.');
    expect(s.profile.persona).toBe(before.persona);
    expect(s.profile.about).toBe(before.about);
    expect(s.profile.definitions).toEqual(before.definitions);
    expect(s.profile.digest).toEqual(before.digest);
    expect(s.profile.rules).toEqual(before.rules);
    expect(s.profile.people).toEqual(before.people);
    expect(onDigestSettingsChanged).toHaveBeenCalledTimes(2);
    expect(await executeCommand(deps, { type: 'undo' }, now + 2000)).toBe('Nothing to undo.');
  });

  it('an addition that would take the persona over the cap is not applied', async () => {
    const s = setup({ onboarding: 'done', persona: 'p'.repeat(PERSONA_MAX - 5), about: 'Web studio' });
    const deps = { ...s.deps, runDigestNow: async () => undefined, onDigestSettingsChanged: vi.fn(), now: 1 };
    const before = s.profile;
    expect(await mergePersona(deps, 'Gupta is a client')).toBe(PERSONA_TOO_LONG);
    expect(s.llm.calls).toHaveLength(0);
    expect(s.profile).toEqual(before);
    expect(await executeCommand(deps, { type: 'undo' }, 2)).toBe('Nothing to undo.');
  });

  it('a profile made by the old interview (no persona) is merged from its current fields, not clobbered', async () => {
    const s = setup({
      onboarding: 'done', onboardingStep: 9, about: 'SEO agency owner',
      definitions: { lead: 'New enquiry', urgent: 'Site down', ignore: 'forwards, good morning messages' },
      digest: { times: ['09:00'], maxLength: 'short', tone: 'concise and friendly' },
    });
    const deps = { ...s.deps, runDigestNow: async () => undefined, onDigestSettingsChanged: vi.fn(), now: 1 };
    const base = 'About: SEO agency owner\nWhat counts as a lead: New enquiry\nWhat counts as urgent: Site down\nWhat to ignore: forwards, good morning messages\nDigest: times 09:00, length short';
    s.llm.queueJson({ about: 'SEO agency owner', lead: 'New enquiry', urgent: 'Site down', ignore: 'forwards, good morning messages, the cricket group' });
    s.llm.queueJson({ rules: [], digest: { times: ['09:00'], maxLength: 'short' } });
    s.llm.queueJson({ people: [] });
    const reply = await mergePersona(deps, 'ignore the cricket group');
    const combined = `${base}\nignore the cricket group`;
    for (const c of s.llm.calls) expect(c.user).toContain(JSON.stringify(combined));
    expect(s.profile.persona).toBe(combined);
    expect(s.profile.definitions).toEqual({ lead: 'New enquiry', urgent: 'Site down', ignore: 'forwards, good morning messages, the cricket group' });
    expect(s.profile.about).toBe('SEO agency owner');
    expect(s.profile.digest.times).toEqual(['09:00']);
    expect(reply).toContain('the cricket group');
    expect(await executeCommand(deps, { type: 'undo' }, 2)).toBe('Undone.');
    expect(s.profile.persona).toBe('');
    expect(s.profile.definitions.ignore).toBe('forwards, good morning messages');
  });

  it('says so when nothing changed', async () => {
    const s = setup({ onboarding: 'done', about: 'Web studio' });
    const deps = { ...s.deps, runDigestNow: async () => undefined, onDigestSettingsChanged: vi.fn(), now: 1 };
    s.llm.failNext(new LlmFormatError('bad'));
    s.llm.failNext(new LlmFormatError('bad'));
    s.llm.failNext(new LlmFormatError('bad'));
    const reply = await mergePersona(deps, 'hmm');
    expect(reply).toMatch(/didn't change/i);
    expect(s.profile.about).toBe('Web studio');
  });
});
