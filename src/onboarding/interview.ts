import { z } from 'zod';
import type { LlmClient, WaPort } from '../types.js';
import type { Db } from '../db/schema.js';
import { MAX_TRACKED_GROUPS, TrackLimitError, saveProfile, trackGroup, type Profile } from '../profile/profile.js';
import { getChat, recordSentByAgent, setChatTracking, upsertChat } from '../db/repo.js';
import { resolveClient as resolveChats } from '../ask/answer.js';
import { buildOnboardingPrompt, type OnboardingKind } from '../llm/prompts.js';
import { LlmFormatError } from '../llm/client.js';

export const PRIVACY_LINE = 'Everything stays on this server. The person who runs the server can technically access it.';
export const DONE_LINE = "Setup done. I'm in trial mode — correct me anytime.";
const RETRY_PREFIX = "Sorry, I didn't catch that.";
export const MODEL_DOWN = "My model isn't reachable right now — send your answer again in a minute.";

/** The answer could not be understood (as opposed to the model being unreachable). */
export class AnswerFormatError extends Error {}
export const isFormatError = (err: unknown): boolean =>
  err instanceof LlmFormatError || err instanceof AnswerFormatError || err instanceof z.ZodError;
export const GROUPS_FAILED = "I couldn't load your groups — you can do this later with 'list my groups'.";
export const NO_GROUPS = "I couldn't find any groups — you can do this later with 'list my groups'.";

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

export const NAME_MAX = 60;
export const TEXT_MAX = 500;
// Sanitisers for anything the model or the owner wrote that ends up in the profile.
export const clean = (s: string, max: number): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
export const name = (s: string): string => clean(s, NAME_MAX);
export const text = (s: string): string => clean(s, TEXT_MAX);
export const phone = (s: string): string => { const d = s.replace(/\D/g, ''); return d ? `+${d}` : ''; };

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
    times: z.array(z.string()).default([]),
    maxLength: z.enum(['short', 'medium', 'long']).optional(),
  }),
  groups: z.object({
    groups: z.array(z.object({ index: z.number().int(), client: z.string().default(''), purpose: z.string().default('') })),
  }),
};
/** The owner's group choice, as extracted by the model from "3 Sharma website, 5 Gupta SEO". */
export const GroupsAnswer = Schemas.groups;
export type GroupsAnswer = z.infer<typeof GroupsAnswer>;

export interface InterviewDeps {
  llm: LlmClient;
  wa: WaPort;
  db: Db;
  profilePath: string;
  getProfile: () => Profile;
  setProfile: (p: Profile) => void;
  log?: (msg: string, err: unknown) => void;
}

export type Group = { id: string; name: string };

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

/** Use the exact stored client name when the owner's text names an existing client (case-insensitive, whitespace-collapsed). */
export function resolveClient(p: Profile, raw: string): string {
  const c = name(raw);
  const lc = c.toLowerCase();
  const exact = p.people.find((x) => x.label === 'client' && clean(x.name, NAME_MAX).toLowerCase() === lc);
  return exact && lc ? exact.name : c;
}

export const MAX_DIGEST_TIMES = 6;
/** "9am", "9:30 pm", "19.00" → "HH:mm", or null. */
export function normalizeTime(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? '0');
  const ap = m[3]?.toLowerCase();
  if (ap) { if (h < 1 || h > 12) return null; h = (h % 12) + (ap === 'pm' ? 12 : 0); }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

/** The owner's groups sorted by name (the numbering shown to them), or null when they can't be loaded. */
export async function listGroupsSorted(wa: Pick<WaPort, 'listGroups'>): Promise<Group[] | null> {
  try {
    const gs = await wa.listGroups();
    return [...gs].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  } catch {
    return null;
  }
}

/** "1. Alpha\n2. Cricket" for the sorted groups. */
export const numberedGroups = (gs: Group[]): string => gs.map((g, i) => `${i + 1}. ${clean(g.name, NAME_MAX)}`).join('\n');

/**
 * Tracks the groups the owner picked by number from `gs` (the list they were shown). Throws
 * AnswerFormatError when groups were named but none is in the list.
 */
export function applyGroups(db: Db, gs: Group[], r: GroupsAnswer, p: Profile): { profile: Profile; note?: string } {
  const seen = new Set<number>();
  const ignored: number[] = [];
  const valid = r.groups.filter((g) => {
    if (!Number.isInteger(g.index) || g.index < 1 || g.index > gs.length) { ignored.push(g.index); return false; }
    if (seen.has(g.index)) return false;
    seen.add(g.index);
    return true;
  });
  if (r.groups.length > 0 && valid.length === 0) throw new AnswerFormatError('no valid group index');
  const chosen = valid.slice(0, MAX_TRACKED_GROUPS);
  const notes: string[] = [];
  if (ignored.length) notes.push(`Ignored: ${[...new Set(ignored)].join(', ')} (not in the list).`);
  if (valid.length > MAX_TRACKED_GROUPS) {
    notes.push(`You picked ${valid.length} groups; I can track up to ${MAX_TRACKED_GROUPS}, so I tracked the first ${MAX_TRACKED_GROUPS}.`);
  }
  let profile = p;
  for (const c of chosen) {
    const g = gs[c.index - 1]!;
    const client = resolveClient(profile, c.client);
    const purpose = text(c.purpose);
    try {
      profile = trackGroup(profile, { jid: g.id, name: name(g.name), client, purpose });
    } catch (e) {
      if (e instanceof TrackLimitError) { notes.push(`I can track up to ${MAX_TRACKED_GROUPS} groups, so I stopped there.`); break; }
      throw e;
    }
    upsertChat(db, { id: g.id, type: 'group', name: g.name });
    setChatTracking(db, g.id, true, client, purpose);
  }
  return { profile, note: notes.join(' ') || undefined };
}

export function createInterview(deps: InterviewDeps): {
  start(): Promise<void>;
  onAnswer(text: string): Promise<'continue' | 'done'>;
} {
  const { llm, wa, db, profilePath } = deps;
  const log = deps.log ?? ((m: string, e: unknown) => console.error(`[onboarding] ${m}`, e));
  let failedStep = -1; // step already re-asked once
  let groupCache: Group[] | null = null;

  const send = async (msg: string): Promise<void> => {
    const id = await wa.sendToSelf(msg);
    recordSentByAgent(db, id);
  };
  const commit = (p: Profile): void => { saveProfile(profilePath, p); deps.setProfile(p); };

  async function loadGroups(): Promise<Group[] | null> {
    if (groupCache) return groupCache;
    groupCache = await listGroupsSorted(wa);
    return groupCache;
  }

  /** Resolves a name / phone / JID the owner wants muted to one chat JID (like the mute command), or null. */
  async function resolveMute(raw: string, p: Profile): Promise<string | null> {
    const t = raw.trim();
    if (!t) return null;
    if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net')) return t;
    const d = t.replace(/\D/g, '');
    if (/^[+\d][\d\s\-()+]*$/.test(t) && d.length >= 7) return `${d}@s.whatsapp.net`;
    const lower = t.toLowerCase();
    const groups = ((await loadGroups()) ?? []).filter((g) => clean(g.name, NAME_MAX).toLowerCase() === lower);
    if (groups.length === 1) return groups[0]!.id;
    if (groups.length > 1) return null;
    const r = resolveChats(db, p, t);
    const ids = r.ids.filter((i) => i.endsWith('@g.us') || i.endsWith('@s.whatsapp.net'));
    return ids.length === 1 && !('ambiguous' in r) ? ids[0]! : null;
  }

  /** A readable name for a muted JID (group subject, saved person, chat name, else the number). */
  function chatName(jid: string, p: Profile): string {
    const g = groupCache?.find((x) => x.id === jid);
    if (g) return clean(g.name, NAME_MAX);
    const d = jid.split('@')[0]!;
    const person = p.people.find((x) => x.phone && x.phone.replace(/\D/g, '') === d);
    if (person) return person.name;
    return getChat(db, jid)?.name ?? d;
  }

  async function questionText(step: number): Promise<string | null> {
    const n = `(${step + 1}/${QUESTIONS.length}) `;
    if (step !== GROUP_STEP) return n + QUESTIONS[step]!;
    const gs = await loadGroups();
    if (!gs || gs.length === 0) return null;
    const list = numberedGroups(gs);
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
      `Muted: ${p.muted.length ? p.muted.map((j) => chatName(j, p)).join(', ') : 'none'}`,
      `Ignore: ${p.definitions.ignore || 'not set'}`,
      p.trackedGroups.length
        ? `Tracked groups:\n${p.trackedGroups.map((g) => `- ${g.name} (${g.client}${g.purpose ? `, ${g.purpose}` : ''})`).join('\n')}`
        : 'Tracked groups: none',
    ];
    await send(lines.join('\n'));
    await send(DONE_LINE);
    commit({ ...deps.getProfile(), onboarding: 'done', onboardingStep: QUESTIONS.length });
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
      await send(groupCache && groupCache.length === 0 ? NO_GROUPS : GROUPS_FAILED);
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
        // Mutes are matched by chat JID everywhere, so names must be resolved here.
        const jids: string[] = [];
        const unresolved: string[] = [];
        for (const n of r.muted.slice(0, 50).map(name).filter(Boolean)) {
          const jid = await resolveMute(n, p);
          if (jid) jids.push(jid); else unresolved.push(n);
        }
        const muted = [...new Set([...p.muted, ...jids])];
        const extra = unresolved.length ? `Also ignore: ${unresolved.join(', ')}.` : '';
        const ignore = text([text(r.ignore), extra].filter(Boolean).join(' '));
        return {
          profile: { ...p, muted, definitions: { ...p.definitions, ignore } },
          note: unresolved.length
            ? `I couldn't find chats called ${unresolved.join(', ')} to mute, so I'll treat them as things to ignore. You can mute later with "mute <name or number>".`
            : undefined,
        };
      }
      case 'questions': {
        const q = text((await call(Schemas.questions)).questions);
        const base = p.about.replace(/ Expected questions: .*$/, '');
        return { profile: q ? { ...p, about: `${base} Expected questions: ${q}`.trim() } : p };
      }
      case 'digest': {
        const r = await call(Schemas.digest);
        const good: string[] = [];
        const bad: string[] = [];
        for (const t of r.times) { const n = normalizeTime(t); if (n) good.push(n); else bad.push(clean(t, 20)); }
        const times = [...new Set(good)].sort();
        const kept = times.slice(0, MAX_DIGEST_TIMES);
        const notes: string[] = [];
        if (bad.length) notes.push(`Ignored times I couldn't read: ${bad.join(', ')}.`);
        if (times.length > kept.length) notes.push(`I keep at most ${MAX_DIGEST_TIMES} digest times.`);
        return {
          profile: { ...p, digest: { ...p.digest, times: kept.length ? kept : p.digest.times, maxLength: r.maxLength ?? p.digest.maxLength } },
          note: notes.join(' ') || undefined,
        };
      }
      case 'groups': {
        const r = await call(Schemas.groups);
        return applyGroups(db, (await loadGroups()) ?? [], r, p);
      }
    }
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
      } catch (err) {
        if (!isFormatError(err)) {
          // Transport/HTTP/timeout: the answer may be fine. Keep the step and ask for it again later.
          log(`model call failed at step ${step}`, err);
          await send(MODEL_DOWN);
          return 'continue';
        }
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
