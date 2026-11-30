import { z } from 'zod';
import type { LlmClient, WaPort } from '../types.js';
import type { Db } from '../db/schema.js';
import { MAX_TRACKED_GROUPS, TrackLimitError, saveProfile, trackGroup, type Profile } from '../profile/profile.js';
import { recordSentByAgent, setChatTracking, upsertChat } from '../db/repo.js';
import { buildOnboardingPrompt, type OnboardingKind } from '../llm/prompts.js';

export const PRIVACY_LINE = 'Everything stays on this server. The person who runs the server can technically access it.';
export const DONE_LINE = "Setup done. I'm in trial mode — correct me anytime.";
const RETRY_PREFIX = "Sorry, I didn't catch that.";
const GROUPS_FAILED = "I couldn't load your groups — you can do this later with 'list my groups'.";

export const QUESTIONS: string[] = [
  'What is your business, and what is your role in it?',
  'Who are your key clients? Send their names and phone numbers.',
  'Who are your team members that appear in client groups? Send their names and phone numbers.',
  'What counts as a lead for you?',
  'What counts as urgent for you?',
  'What should I ignore or mute?',
  'Which questions do you expect to ask me?',
  'When do you want your digests, and how long should they be (short, medium or long)?',
  'Which of your groups should I track (up to 15), and for which client and purpose?',
];
const GROUP_STEP = QUESTIONS.length - 1;
const KINDS: OnboardingKind[] = ['about', 'clients', 'team', 'lead', 'urgent', 'ignore', 'questions', 'digest', 'groups'];

const NAME_MAX = 60;
const TEXT_MAX = 500;
const clean = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
const name = (s: string): string => clean(s, NAME_MAX);
const text = (s: string): string => clean(s, TEXT_MAX);
const phone = (s: string): string => { const d = s.replace(/\D/g, ''); return d ? `+${d}` : ''; };

const Contact = z.object({ name: z.string(), phone: z.string().default('') });
const Schemas = {
  about: z.object({ about: z.string() }),
  clients: z.object({ clients: z.array(Contact) }),
  team: z.object({ team: z.array(Contact) }),
  lead: z.object({ definition: z.string() }),
  urgent: z.object({ definition: z.string() }),
  ignore: z.object({ ignore: z.string(), muted: z.array(z.string()).default([]) }),
  questions: z.object({ questions: z.string() }),
  digest: z.object({
    times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)).default([]),
    maxLength: z.enum(['short', 'medium', 'long']).optional(),
  }),
  groups: z.object({
    groups: z.array(z.object({ index: z.number().int(), client: z.string().default(''), purpose: z.string().default('') })),
  }),
};

export interface InterviewDeps {
  llm: LlmClient;
  wa: WaPort;
  db: Db;
  profilePath: string;
  getProfile: () => Profile;
  setProfile: (p: Profile) => void;
}

type Group = { id: string; name: string };

function mergePeople(p: Profile, label: 'client' | 'team', contacts: { name: string; phone: string }[]): Profile {
  let people = p.people;
  for (const c of contacts.slice(0, 50)) {
    const n = name(c.name);
    if (!n) continue;
    const ph = phone(c.phone);
    people = people.filter((x) => !(x.label === label && (x.name.toLowerCase() === n.toLowerCase() || (ph && x.phone === ph))));
    people = [...people, { name: n, phone: ph, label }];
  }
  return { ...p, people };
}

/** Use the exact stored client name when the owner's text refers to an existing client. */
function resolveClient(p: Profile, raw: string): string {
  const c = name(raw);
  const lc = c.toLowerCase();
  if (!lc) return c;
  const clients = p.people.filter((x) => x.label === 'client');
  const exact = clients.find((x) => x.name.toLowerCase() === lc);
  if (exact) return exact.name;
  const partial = clients
    .filter((x) => { const n = x.name.toLowerCase(); return n.length > 0 && (lc.includes(n) || n.includes(lc)); })
    .sort((a, b) => b.name.length - a.name.length)[0];
  return partial ? partial.name : c;
}

export function createInterview(deps: InterviewDeps): {
  start(): Promise<void>;
  onAnswer(text: string): Promise<'continue' | 'done'>;
} {
  const { llm, wa, db, profilePath } = deps;
  let failedStep = -1; // step already re-asked once
  let groupCache: Group[] | null = null;

  const send = async (msg: string): Promise<void> => {
    const id = await wa.sendToSelf(msg);
    recordSentByAgent(db, id);
  };
  const commit = (p: Profile): void => { saveProfile(profilePath, p); deps.setProfile(p); };

  async function loadGroups(): Promise<Group[] | null> {
    if (groupCache) return groupCache;
    try {
      const gs = await wa.listGroups();
      groupCache = [...gs].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return groupCache;
    } catch {
      return null;
    }
  }

  async function questionText(step: number): Promise<string | null> {
    const n = `(${step + 1}/${QUESTIONS.length}) `;
    if (step !== GROUP_STEP) return n + QUESTIONS[step]!;
    const gs = await loadGroups();
    if (!gs || gs.length === 0) return null;
    const list = gs.map((g, i) => `${i + 1}. ${clean(g.name, NAME_MAX)}`).join('\n');
    return `${n}${QUESTIONS[step]}\n${list}\nReply like "3 Sharma Traders website, 5 Sharma Traders SEO", or "skip".`;
  }

  async function finish(): Promise<'done'> {
    const p = deps.getProfile();
    const clients = p.people.filter((x) => x.label === 'client').length;
    const team = p.people.filter((x) => x.label === 'team').length;
    const lines = [
      'Here is what I have:',
      `Business: ${p.about || 'not set'}`,
      `Clients: ${clients}, team: ${team}`,
      `Lead: ${p.definitions.lead || 'not set'}`,
      `Urgent: ${p.definitions.urgent || 'not set'}`,
      `Digests: ${p.digest.times.join(', ')} (${p.digest.maxLength})`,
      p.trackedGroups.length
        ? `Tracked groups:\n${p.trackedGroups.map((g) => `- ${g.name} (${g.client}${g.purpose ? `, ${g.purpose}` : ''})`).join('\n')}`
        : 'Tracked groups: none',
    ];
    commit({ ...p, onboarding: 'done', onboardingStep: QUESTIONS.length });
    await send(lines.join('\n'));
    await send(DONE_LINE);
    return 'done';
  }

  /** Ask the question at the current step; steps with nothing to ask are skipped. */
  async function askCurrent(prefix = ''): Promise<'continue' | 'done'> {
    for (;;) {
      const step = deps.getProfile().onboardingStep;
      if (step >= QUESTIONS.length) return finish();
      const q = await questionText(step);
      if (q !== null) {
        await send(prefix + (step === 0 && !prefix ? `${PRIVACY_LINE}\n\n` : '') + q);
        return 'continue';
      }
      // groups step with nothing to list
      await send(groupCache && groupCache.length === 0 ? "I couldn't find any groups — you can do this later with 'list my groups'." : GROUPS_FAILED);
      commit({ ...deps.getProfile(), onboardingStep: step + 1 });
    }
  }

  const advance = (p: Profile): Profile => ({ ...p, onboardingStep: p.onboardingStep + 1 });

  async function apply(step: number, answer: string, p: Profile): Promise<{ profile: Profile; note?: string }> {
    const kind = KINDS[step]!;
    const prompt = buildOnboardingPrompt(kind, answer);
    const call = <T>(schema: z.ZodType<T>): Promise<T> =>
      llm.json({ ...prompt, schema, priority: 'ask', size: 'small' });
    switch (kind) {
      case 'about': return { profile: { ...p, about: text((await call(Schemas.about)).about) } };
      case 'clients': return { profile: mergePeople(p, 'client', (await call(Schemas.clients)).clients) };
      case 'team': return { profile: mergePeople(p, 'team', (await call(Schemas.team)).team) };
      case 'lead': return { profile: { ...p, definitions: { ...p.definitions, lead: text((await call(Schemas.lead)).definition) } } };
      case 'urgent': return { profile: { ...p, definitions: { ...p.definitions, urgent: text((await call(Schemas.urgent)).definition) } } };
      case 'ignore': {
        const r = await call(Schemas.ignore);
        const muted = [...new Set([...p.muted, ...r.muted.map(name).filter(Boolean)])];
        return { profile: { ...p, muted, definitions: { ...p.definitions, ignore: text(r.ignore) } } };
      }
      case 'questions': {
        const q = text((await call(Schemas.questions)).questions);
        const base = p.about.replace(/ Expected questions: .*$/, '');
        return { profile: q ? { ...p, about: `${base} Expected questions: ${q}`.trim() } : p };
      }
      case 'digest': {
        const r = await call(Schemas.digest);
        const times = [...new Set(r.times)].sort();
        return {
          profile: { ...p, digest: { ...p.digest, times: times.length ? times : p.digest.times, maxLength: r.maxLength ?? p.digest.maxLength } },
        };
      }
      case 'groups': return applyGroups(await call(Schemas.groups), p);
    }
  }

  async function applyGroups(r: z.infer<typeof Schemas.groups>, p: Profile): Promise<{ profile: Profile; note?: string }> {
    const gs = (await loadGroups()) ?? [];
    const seen = new Set<number>();
    const valid = r.groups.filter((g) => {
      if (!Number.isInteger(g.index) || g.index < 1 || g.index > gs.length || seen.has(g.index)) return false;
      seen.add(g.index);
      return true;
    });
    if (r.groups.length > 0 && valid.length === 0) throw new Error('no valid group index');
    const chosen = valid.slice(0, MAX_TRACKED_GROUPS);
    let note: string | undefined = valid.length > MAX_TRACKED_GROUPS
      ? `You picked ${valid.length} groups; I can track up to ${MAX_TRACKED_GROUPS}, so I tracked the first ${MAX_TRACKED_GROUPS}.`
      : undefined;
    let profile = p;
    for (const c of chosen) {
      const g = gs[c.index - 1]!;
      const client = resolveClient(profile, c.client);
      const purpose = text(c.purpose);
      try {
        profile = trackGroup(profile, { jid: g.id, name: name(g.name), client, purpose });
      } catch (e) {
        if (e instanceof TrackLimitError) { note = `I can track up to ${MAX_TRACKED_GROUPS} groups, so I stopped there.`; break; }
        throw e;
      }
      upsertChat(db, { id: g.id, type: 'group', name: g.name });
      setChatTracking(db, g.id, true, client, purpose);
    }
    return { profile, note };
  }

  return {
    async start() {
      if (deps.getProfile().onboarding === 'done') return;
      await askCurrent();
    },

    async onAnswer(answer: string) {
      const p = deps.getProfile();
      if (p.onboarding === 'done') return 'done';
      const step = p.onboardingStep;
      if (step >= QUESTIONS.length) return finish();

      if (answer.trim().toLowerCase() === 'skip') {
        failedStep = -1;
        commit(advance(p));
        return askCurrent();
      }
      let result: { profile: Profile; note?: string };
      try {
        result = await apply(step, answer, p);
      } catch {
        if (failedStep !== step) {
          failedStep = step;
          return askCurrent(`${RETRY_PREFIX}\n\n`);
        }
        failedStep = -1;
        commit(advance(p));
        return askCurrent();
      }
      failedStep = -1;
      commit(advance(result.profile));
      if (result.note) await send(result.note);
      return askCurrent();
    },
  };
}
