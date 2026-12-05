// Persona-based setup: the owner (or the operator, in persona.md) describes themselves in free text;
// the small model expands it into the profile; the owner confirms a plain-English summary, picks groups and
// says who's who among the people they chat with most.
import { existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { LlmClient } from '../types.js';
import { addRule, saveProfile, type Profile } from '../profile/profile.js';
import { clearPendingActions, recordSentByAgent } from '../db/repo.js';
import { freshPeopleList, isSkip, readWhoAnswer, whosWho } from '../contacts/whos-who.js';
import { assignPeople, parseAssignment } from '../contacts/assign.js';
import { LlmFormatError } from '../llm/client.js';
import { buildOnboardingPrompt, buildPersonaPrompt, type PersonaPart } from '../llm/prompts.js';
import { commit as commitProfile, logUndoEntry, type CommandDeps, type UndoOp } from '../commands/commands.js';
import {
  GROUPS_FAILED, GroupsAnswer, MAX_DIGEST_TIMES, NO_GROUPS, PRIVACY_LINE, applyGroups, isFormatError, listGroupsSorted,
  name, normalizeTime, numberedGroups, phone, text, type Group, type InterviewDeps,
} from './interview.js';

export const ASK_PERSONA = "Tell me about yourself and how you use WhatsApp — your work, your clients, what's urgent for you, what you'd like me to ignore. Write as much as you like.";
export const PERSONA_DONE = 'All set. I\'m in trial mode — just talk to me normally, and say "help" any time.';
/** Added after people were tagged at the people step. */
export const KEEP_TAGGING = 'You can keep tagging any time — say "who\'s who" or "Ravi is my designer".';
/** Sent when the reply at the people step can't be read: setup finishes anyway. */
export const PEOPLE_LATER = 'No problem — you can say "who\'s who" any time to tag people.';
/** Whole replies that pass on the people step ("no", "ok", "that's all", "nahi"). */
const PEOPLE_SKIP = new Set([
  'skip', 'skip it', 'skip for now', 'skip this', 'no', 'none', 'nope', 'nothing', 'ok', 'okay', 'done', 'thats all',
  'later', 'not now', 'no thanks', 'nahi', 'vaddu', 'venda',
]);
const isPeopleSkip = (t: string): boolean =>
  PEOPLE_SKIP.has(t.toLowerCase().replace(/[‘’']/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim());
export const PERSONA_MODEL_DOWN = "My AI model isn't reachable right now — send that again in a minute.";
const START_MODEL_DOWN = "My AI model isn't reachable right now, so I can't set things up yet — send me any message in a minute and I'll carry on.";
const GROUP_QUESTION = 'Which groups should I track (up to 15), and for which client? e.g. "3 Sharma website, 5 Gupta SEO" — or "skip"';
const GROUPS_UNCLEAR = "I couldn't work out which groups you meant — you can track them later with 'list my groups'.";
const RETRY_PREFIX = "Sorry, I didn't catch that.\n\n";
const SUMMARY_END = "Tell me anything to change, or say 'looks good'.";
export const PERSONA_TOO_LONG = "That's more than I can keep in your description — could you send a shorter version, or tell me just what changed?";
const LONG_NOTE = 'Your description was long; I used the first part.';
export const PERSONA_MAX = 8000;
const MAX_RULES = 10;
const MAX_PEOPLE = 50;

type Person = Profile['people'][number];
type Rule = Profile['rules'][number];
export type PersonaLabel = 'client' | 'team' | 'vip' | 'family';

export interface PersonaPatch {
  about: string;
  lead: string;
  urgent: string;
  ignore: string;
  rules: string[];
  digest: { times?: string[]; maxLength?: 'short' | 'medium' | 'long'; tone?: string };
  people: { name: string; phone: string; label: PersonaLabel }[];
}

// ---------- persona file ----------

/** The persona file's text without template comments (<!-- --> blocks and lines starting with "#"); '' if missing or empty. */
export function readPersonaFile(path: string): string {
  let raw: string;
  try {
    if (!existsSync(path)) return '';
    raw = readFileSync(path, 'utf8');
  } catch {
    return '';
  }
  return raw
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split('\n')
    .filter((l) => !l.trimStart().startsWith('#'))
    .join('\n')
    .trim();
}

/** Caps a description at PERSONA_MAX before it is expanded, so what is stored is exactly what was expanded. */
function capPersona(t: string): { persona: string; cut: boolean } {
  const trimmed = t.trim();
  return trimmed.length > PERSONA_MAX ? { persona: trimmed.slice(0, PERSONA_MAX).trim(), cut: true } : { persona: trimmed, cut: false };
}

// ---------- expansion (three focused calls, lenient schemas) ----------

const asObject = (v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const str = z.preprocess((v) => (typeof v === 'string' ? v : ''), z.string()).catch('');
const strings = (max: number) => z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
  .transform((a) => a.filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, max)).catch([]);

const ProfilePart = z.preprocess(asObject, z.object({ about: str, lead: str, urgent: str, ignore: str }));
const RulesPart = z.preprocess(asObject, z.object({
  rules: strings(MAX_RULES),
  digest: z.preprocess(asObject, z.object({
    times: strings(MAX_DIGEST_TIMES * 2),
    maxLength: z.enum(['short', 'medium', 'long']).optional().catch(undefined),
    tone: str,
  })).catch({ times: [], maxLength: undefined, tone: '' }),
}));

function labelOf(v: unknown): PersonaLabel | null {
  const l = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (/^(client|customer)s?$/.test(l)) return 'client';
  if (/^(team|team member|staff|employee|colleague)s?$/.test(l)) return 'team';
  if (l === 'vip' || l === 'vips') return 'vip';
  if (l === 'family') return 'family';
  return null;
}
const PeoplePart = z.preprocess(asObject, z.object({
  people: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
    .transform((a) => a.flatMap((x) => {
      const o = asObject(x) as { name?: unknown; phone?: unknown; label?: unknown };
      const label = labelOf(o.label);
      if (typeof o.name !== 'string' || !o.name.trim() || !label) return [];
      const ph = typeof o.phone === 'string' || typeof o.phone === 'number' ? String(o.phone) : '';
      return [{ name: o.name, phone: ph, label }];
    })).catch([]),
}));

async function extract<T>(llm: LlmClient, part: PersonaPart, persona: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
  try {
    return await llm.json({ ...buildPersonaPrompt(part, persona), schema, priority: 'ask', size: 'understand' });
  } catch (e) {
    // Unusable output just means nothing was found; an unreachable model is the caller's to report.
    if (e instanceof LlmFormatError || e instanceof z.ZodError) return fallback;
    throw e;
  }
}

/** Expands a free-text persona into profile fields. Format errors give empty fields; transport errors throw. */
export async function expandPersona(llm: LlmClient, persona: string): Promise<PersonaPatch> {
  const pr = await extract(llm, 'profile', persona, ProfilePart, { about: '', lead: '', urgent: '', ignore: '' });
  const ru = await extract(llm, 'rules', persona, RulesPart, { rules: [], digest: { times: [], maxLength: undefined, tone: '' } });
  const pe = await extract(llm, 'people', persona, PeoplePart, { people: [] });

  const rules: string[] = [];
  for (const r of ru.rules.map(text)) if (r && !rules.some((x) => x.toLowerCase() === r.toLowerCase())) rules.push(r);
  const times = [...new Set(ru.digest.times.map(normalizeTime).filter((t): t is string => t !== null))].sort().slice(0, MAX_DIGEST_TIMES);
  const tone = text(ru.digest.tone);
  const people: PersonaPatch['people'] = [];
  for (const x of pe.people.slice(0, MAX_PEOPLE)) {
    const n = name(x.name);
    if (!n || people.some((y) => y.label === x.label && y.name.toLowerCase() === n.toLowerCase())) continue;
    people.push({ name: n, phone: phone(x.phone), label: x.label });
  }
  return {
    about: text(pr.about), lead: text(pr.lead), urgent: text(pr.urgent), ignore: text(pr.ignore),
    rules,
    digest: {
      ...(times.length ? { times } : {}),
      ...(ru.digest.maxLength ? { maxLength: ru.digest.maxLength } : {}),
      ...(tone ? { tone } : {}),
    },
    people,
  };
}

/** True when the expansion found nothing at all (e.g. every call gave unusable output). */
export function isEmptyPatch(x: PersonaPatch): boolean {
  return !x.about && !x.lead && !x.urgent && !x.ignore && x.rules.length === 0 && x.people.length === 0
    && !x.digest.times?.length && !x.digest.maxLength && !x.digest.tone;
}

// ---------- applying ----------

const digitsOf = (s: string): string => s.replace(/\D/g, '');

/**
 * Stores `persona` verbatim and replaces the persona-derived fields with `patch`. Learned examples,
 * owner-added rules and owner-tagged people are kept. Empty patch fields keep the current value, so a
 * thin or unreadable expansion never wipes what is already there.
 */
export function applyPersona(p: Profile, persona: string, patch: PersonaPatch): Profile {
  let out: Profile = {
    ...p,
    persona: persona.slice(0, PERSONA_MAX),
    about: patch.about || p.about,
    definitions: {
      lead: patch.lead || p.definitions.lead,
      urgent: patch.urgent || p.definitions.urgent,
      ignore: patch.ignore || p.definitions.ignore,
    },
    digest: {
      ...p.digest,
      ...(patch.digest.times?.length ? { times: patch.digest.times } : {}),
      ...(patch.digest.maxLength ? { maxLength: patch.digest.maxLength } : {}),
      ...(patch.digest.tone ? { tone: patch.digest.tone } : {}),
    },
  };

  if (patch.rules.length) {
    const own = p.rules.filter((r) => r.source !== 'persona');
    const old = p.rules.filter((r) => r.source === 'persona');
    out = { ...out, rules: own };
    for (const t of patch.rules) {
      const lc = t.toLowerCase();
      if (out.rules.some((r) => r.text.toLowerCase() === lc)) continue;
      const same = old.find((r) => r.text.toLowerCase() === lc);
      if (same) { out = { ...out, rules: [...out.rules, same].sort((a, b) => a.id - b.id) }; continue; }
      out = addRule(out, t);
      const added = out.rules[out.rules.length - 1]!;
      out = { ...out, rules: [...out.rules.slice(0, -1), { ...added, source: 'persona' }] };
    }
  }

  if (patch.people.length) {
    const others = p.people.filter((x) => x.source !== 'persona');
    const old = p.people.filter((x) => x.source === 'persona');
    const sameName = (a: { name: string; label: string }, b: { name: string; label: string }): boolean =>
      a.label === b.label && a.name.toLowerCase() === b.name.toLowerCase();
    const people: Person[] = [...others];
    for (const x of patch.people) {
      const d = digitsOf(x.phone);
      if (others.some((o) => sameName(o, x) || (d && digitsOf(o.phone) === d))) continue;
      const prev = old.find((o) => sameName(o, x));
      if (prev && !x.phone) { people.push(prev); continue; }
      people.push({ name: x.name, phone: x.phone, label: x.label, source: 'persona' });
    }
    out = { ...out, people };
  }
  return out;
}

// ---------- summary ----------

const joinAnd = (xs: string[]): string => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const NOT_TOLD = 'not told yet';

/** The plain-English "Here's how I understand you" summary, ending with the confirmation question. */
export function personaSummary(p: Profile): string {
  const listOf = (label: string): string => {
    const xs = p.people.filter((x) => x.label === label);
    return xs.length ? xs.map((x) => (x.phone ? `${x.name} (${x.phone})` : x.name)).join(', ') : 'none yet';
  };
  const missing: string[] = [];
  if (!p.about) missing.push('what you do');
  if (!p.definitions.lead) missing.push('what counts as a lead');
  if (!p.definitions.urgent) missing.push("what's urgent for you");
  if (!p.definitions.ignore) missing.push('what to ignore');
  if (!p.people.some((x) => x.label === 'client')) missing.push('your main clients');
  const noNumber = p.people.filter((x) => (x.label === 'client' || x.label === 'team') && !x.phone).map((x) => x.name);

  const rules = p.rules.filter((r) => r.source === 'persona').map((r) => r.text);
  const lines = [
    "Here's how I understand you:",
    `• Your work: ${p.about || NOT_TOLD}`,
    `• A lead is: ${p.definitions.lead || NOT_TOLD}`,
    `• Urgent: ${p.definitions.urgent || NOT_TOLD}`,
    `• I'll ignore: ${p.definitions.ignore || NOT_TOLD}`,
    `• Digests: at ${joinAnd(p.digest.times)}, ${p.digest.maxLength} length`,
    `• Clients: ${listOf('client')}`,
    `• Team: ${listOf('team')}`,
    ...(rules.length ? [`• I'll keep in mind: ${rules.join('; ')}`] : []),
  ];
  const asks: string[] = [];
  if (missing.length) asks.push(`I'm still missing ${joinAnd(missing)} — tell me if you'd like to add them.`);
  if (noNumber.length) asks.push(`${joinAnd(noNumber)}: I'll match them to your contacts in a moment.`);
  return [lines.join('\n'), ...asks, SUMMARY_END].join('\n\n');
}

// ---------- "looks good" ----------

const LOOKS_GOOD = new Set(['yes', 'looks good', 'correct', 'thats right', 'perfect', 'ok', 'okay', 'fine']);
/** Words a short confirmation may be made of ("yes looks good", "all good", "sounds good", "spot on"). */
const CONFIRM_WORDS = new Set([
  'yes', 'yeah', 'yep', 'ok', 'okay', 'looks', 'look', 'good', 'great', 'fine', 'correct', 'right', 'perfect',
  'sounds', 'all', 'thats', 'its', 'spot', 'on', 'exactly', 'sure',
]);
const MAX_CONFIRM_WORDS = 6;

/** A plain confirmation of the summary; anything else is a correction. */
export function isLooksGood(t: string): boolean {
  const n = t.toLowerCase().replace(/[‘’']/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (LOOKS_GOOD.has(n)) return true;
  const words = n ? n.split(' ') : [];
  if (words.length === 0) return t.includes('👍') && !/[\p{L}\p{N}]/u.test(t);
  return words.length <= MAX_CONFIRM_WORDS && words.every((w) => CONFIRM_WORDS.has(w));
}

// ---------- the onboarding flow ----------

export interface PersonaOnboarding {
  start(): Promise<void>;
  onAnswer(text: string): Promise<'continue' | 'done'>;
}

export function createPersonaOnboarding(deps: InterviewDeps & { personaPath: string; now?: () => number }): PersonaOnboarding {
  const { llm, wa, db, profilePath } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string, e: unknown) => console.error(`[onboarding] ${m}`, e));
  let groups: Group[] | null = null;
  let groupRetried = false;

  const send = async (msg: string): Promise<void> => {
    const id = await wa.sendToSelf(msg);
    recordSentByAgent(db, id);
  };
  const commit = (p: Profile): void => { saveProfile(profilePath, p); deps.setProfile(p); };
  /** What the who's who list needs to tag people (no digest is run or rescheduled during onboarding). */
  const cmdDeps = (): CommandDeps & { now: number } => ({
    llm, wa, db, profilePath, getProfile: deps.getProfile, setProfile: deps.setProfile,
    runDigestNow: async () => {}, onDigestSettingsChanged: () => {}, now: now(),
  });

  /** Expands `raw` (capped first) and sends the summary. `correction`: an empty expansion changes nothing. */
  async function expandAndConfirm(raw: string, prefix = '', correction = false): Promise<'continue'> {
    const { persona, cut } = capPersona(raw);
    const patch = await expandPersona(llm, persona);
    if (correction && isEmptyPatch(patch)) {
      await send(RETRY_PREFIX + personaSummary(deps.getProfile()));
      return 'continue';
    }
    commit({ ...applyPersona(deps.getProfile(), persona, patch), personaStage: 'confirm' });
    await send(prefix + (cut ? `${LONG_NOTE}\n\n` : '') + personaSummary(deps.getProfile()));
    return 'continue';
  }

  /** First contact: use the operator's persona file, else ask the owner to describe themselves. */
  async function begin(prefix: string): Promise<void> {
    const persona = readPersonaFile(deps.personaPath);
    if (!persona) {
      await send(prefix + ASK_PERSONA);
      commit({ ...deps.getProfile(), personaStage: 'need_persona' });
      return;
    }
    await expandAndConfirm(persona, prefix);
  }

  async function finish(note?: string): Promise<'done'> {
    if (note) await send(note);
    await send(PERSONA_DONE);
    commit({ ...deps.getProfile(), onboarding: 'done', personaStage: 'done' });
    return 'done';
  }

  /** What was set up at the group step: its note and the groups now tracked. */
  function groupsNote(note?: string): string {
    const tracked = deps.getProfile().trackedGroups.map((g) => `${g.name} (${g.client})`);
    return [note, tracked.length ? `Tracking: ${tracked.join(', ')}.` : ''].filter(Boolean).join('\n');
  }

  /** The who's who list (after `before`, the group step's note); with no contacts yet, finishes straight away. */
  async function askPeople(before = ''): Promise<'continue' | 'done'> {
    const { text: list, count } = whosWho(cmdDeps());
    if (count === 0) return finish([before, list].filter(Boolean).join('\n\n'));
    if (before) await send(before);
    await send(list);
    commit({ ...deps.getProfile(), personaStage: 'people' });
    return 'continue';
  }

  /**
   * The reply to the who's who list: numbers ("1 is team"), names ("Ravi is my designer") or a pass ("no", "ok").
   * Anything else finishes setup too, with a line on how to tag people later — the step never loops.
   */
  async function answerPeople(answer: string): Promise<'continue' | 'done'> {
    const at = now();
    if (!freshPeopleList(db, at)) return askPeople();
    const r = readWhoAnswer(cmdDeps(), answer, at);
    if (r?.tagged) {
      await send(`${r.reply}\n\n${KEEP_TAGGING}`);
      return finish();
    }
    const named = r ? null : parseAssignment(answer);
    if (named) {
      clearPendingActions(db); // the numbered list is done with; a "Which …?" question from assignPeople may replace it
      await send(`${assignPeople(cmdDeps(), named)}\n\n${KEEP_TAGGING}`);
      return finish();
    }
    clearPendingActions(db);
    if (isPeopleSkip(answer)) return finish();
    return finish(PEOPLE_LATER);
  }

  async function askGroups(prefix = ''): Promise<'continue' | 'done'> {
    groups = await listGroupsSorted(wa);
    if (!groups || groups.length === 0) {
      await send(groups ? NO_GROUPS : GROUPS_FAILED);
      return askPeople();
    }
    await send(`${prefix}${numberedGroups(groups)}\n\n${GROUP_QUESTION}`);
    return 'continue';
  }

  async function pickGroups(answer: string): Promise<'continue' | 'done'> {
    if (isSkip(answer)) return askPeople();
    const gs = groups ?? (groups = await listGroupsSorted(wa)) ?? [];
    try {
      const r = await llm.json({ ...buildOnboardingPrompt('groups', answer), schema: GroupsAnswer, priority: 'ask', size: 'small' });
      const res = applyGroups(db, gs, r, deps.getProfile());
      commit(res.profile);
      groupRetried = false;
      return askPeople(groupsNote(res.note));
    } catch (err) {
      if (!isFormatError(err)) throw err;
      if (!groupRetried) { groupRetried = true; return askGroups(RETRY_PREFIX); }
      groupRetried = false;
      await send(GROUPS_UNCLEAR);
      return askPeople();
    }
  }

  return {
    async start() {
      const p = deps.getProfile();
      if (p.onboarding === 'done') return;
      switch (p.personaStage) {
        case 'none':
          try {
            await begin(`${PRIVACY_LINE}\n\n`);
          } catch (err) {
            log('persona expansion failed at start', err);
            await send(`${PRIVACY_LINE}\n\n${START_MODEL_DOWN}`);
          }
          return;
        case 'need_persona': await send(ASK_PERSONA); return;
        case 'confirm': await send(personaSummary(p)); return;
        case 'groups': await askGroups(); return;
        case 'people': await askPeople(); return;
        case 'done': await finish(); return;
      }
    },

    async onAnswer(answer: string) {
      const p = deps.getProfile();
      if (p.onboarding === 'done') return 'done';
      const t = answer.trim();
      try {
        switch (p.personaStage) {
          case 'none': await begin(''); return 'continue';
          case 'need_persona': return await expandAndConfirm(t);
          case 'confirm':
            if (isLooksGood(t)) {
              commit({ ...p, personaStage: 'groups' });
              return await askGroups();
            }
          {
            const combined = [p.persona, `Corrections from the owner: ${t}`].filter(Boolean).join('\n');
            // Never cut a correction off: the newest text would be silently lost.
            if (combined.length > PERSONA_MAX) { await send(PERSONA_TOO_LONG); return 'continue'; }
            return await expandAndConfirm(combined, '', true);
          }
          case 'groups': return await pickGroups(t);
          case 'people': return await answerPeople(t);
          case 'done': return await finish();
        }
      } catch (err) {
        // Transport/HTTP/timeout: the answer may be fine. Keep the stage and ask for it again.
        log(`model call failed at persona stage ${p.personaStage}`, err);
        await send(PERSONA_MODEL_DOWN);
        return 'continue';
      }
    },
  };
}

// ---------- later additions ----------

const samePerson = (a: Person, b: Person): boolean => a.name === b.name && a.phone === b.phone && a.label === b.label;

/**
 * The text a persona merge starts from. A profile made by the old interview has no persona: its current
 * fields are written out instead, so expanding base + addition keeps them rather than clobbering them.
 */
export function personaBase(p: Profile): string {
  if (p.persona) return p.persona;
  return [
    p.about && `About: ${p.about}`,
    p.definitions.lead && `What counts as a lead: ${p.definitions.lead}`,
    p.definitions.urgent && `What counts as urgent: ${p.definitions.urgent}`,
    p.definitions.ignore && `What to ignore: ${p.definitions.ignore}`,
    `Digest: times ${p.digest.times.join(', ')}, length ${p.digest.maxLength}`,
  ].filter(Boolean).join('\n');
}

/**
 * Merges more self-description into the profile: re-expands persona + text, applies it, logs one undo
 * entry and replies with what changed. Transport errors throw (the caller reports them).
 */
export async function mergePersona(deps: CommandDeps & { now: number }, addition: string): Promise<string> {
  const before = deps.getProfile();
  const persona = [personaBase(before), addition.trim()].filter(Boolean).join('\n');
  // Stored text must be exactly the expanded text, and the newest addition must never be cut off.
  if (persona.length > PERSONA_MAX) return PERSONA_TOO_LONG;
  const patch = await expandPersona(deps.llm, persona);
  const after = applyPersona(deps.getProfile(), persona, patch);

  const rulesAdded: Rule[] = after.rules.filter((r) => !before.rules.some((b) => b.id === r.id));
  const rulesRemoved: Rule[] = before.rules.filter((r) => !after.rules.some((a) => a.id === r.id));
  const peopleAdded = after.people.filter((x) => !before.people.some((b) => samePerson(b, x)));
  const peopleRemoved = before.people.filter((x) => !after.people.some((a) => samePerson(a, x)));
  const digestChanged = JSON.stringify(before.digest) !== JSON.stringify(after.digest);

  const changes: string[] = [];
  if (after.about !== before.about) changes.push(`your work: ${after.about}`);
  const defs = [['lead', 'what counts as a lead'], ['urgent', "what's urgent"], ['ignore', 'what I ignore']] as const;
  for (const [k, label] of defs) if (after.definitions[k] !== before.definitions[k]) changes.push(`${label}: ${after.definitions[k]}`);
  if (digestChanged) changes.push(`digests: at ${joinAnd(after.digest.times)}, ${after.digest.maxLength} length`);
  for (const r of rulesAdded) changes.push(`new rule: "${r.text}"`);
  for (const r of rulesRemoved) changes.push(`dropped rule: "${r.text}"`);
  for (const x of peopleAdded) changes.push(`added ${x.name} (${x.label}${x.phone ? `, ${x.phone}` : ''})`);
  for (const x of peopleRemoved) changes.push(`removed ${x.name} (${x.label})`);

  const op: UndoOp = {
    k: 'persona', about: before.about, definitions: before.definitions, digest: before.digest, persona: before.persona,
    rulesAdded: rulesAdded.map((r) => r.id), rulesRemoved, peopleAdded, peopleRemoved,
  };
  logUndoEntry(deps, deps.now, { ops: [op], ...(digestChanged ? { digest: true } : {}) });
  commitProfile(deps, after);
  if (digestChanged) deps.onDigestSettingsChanged();
  if (changes.length === 0) return 'Thanks — I\'ve added that to what I know about you, but it didn\'t change anything in your setup. Say "undo" to take it back.';
  return `Got it — I've updated what I know about you:\n${changes.map((c) => `• ${c}`).join('\n')}\nSay "undo" to take it back.`;
}
