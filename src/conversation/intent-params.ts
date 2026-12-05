// Turns a matched intent plus the owner's own words into one action: the parameters are read
// deterministically first (numbers, times, windows, labels); a tiny per-intent LLM call fills only what
// a few intents (track a group, tag a contact, mute/unmute) still miss. A required field that is still
// missing becomes one plain question.
import { z } from 'zod';
import { LlmFormatError } from '../llm/client.js';
import { buildIntentParamsPrompt, type ParamIntent } from '../llm/prompts.js';
import { ContactLabel } from '../profile/profile.js';
import { parseAssignment, roleLabel } from '../contacts/parse-assignment.js';
import { normalizeTime, MAX_DIGEST_TIMES } from '../onboarding/interview.js';
import type { LlmClient } from '../types.js';
import type { IntentId } from './intent-bank.js';
import { callWindow, namedWindow } from './calls.js';
import { parseWindow, type ItemVerb } from './shortcuts.js';
import type { OwnerAction } from './types.js';
import { contentWords, descriptiveText } from './references.js';

export interface ParamCtx {
  llm: LlmClient; now: number; timezone: string;
  /** The digest times set now, so a message naming one time ("move the evening digest to 8pm") keeps the others. */
  digestTimes?: readonly string[];
}
/** An action, a plain question for a missing field, or null when the intent can't be acted on from the text. */
export type IntentResult = OwnerAction | { needs: string } | null;

export const GROUP_NUMBER_Q = 'Which group number? Send "list my groups" to see them.';
export const RULE_NUMBER_Q = 'Which rule number? Send "what have you learned" to see them.';
export const EXAMPLE_NUMBER_Q = 'Which example number? Send "what have you learned" to see them.';
export const CLIENT_Q = 'Which client is that group for? For example: "track group 3 for Sharma, website".';
export const TIMES_Q = 'What times should digests come? For example: "digest at 9am and 7pm".';
export const LENGTH_Q = 'Should digests be short, medium or long?';
export const PHONE_Q = 'What\'s their phone number? For example: "Priya +91 98765 43210 is a client".';
export const NAME_Q = 'What\'s their name? For example: "Priya +91 98765 43210 is a client".';
export const LABEL_Q = 'What should I tag them as — client, lead, VIP, team or family?';
export const ONE_AT_A_TIME = 'One at a time please — which one?';
const targetQ = (verb: 'mute' | 'unmute'): string =>
  `Which chat should I ${verb}? Send its group number from "list my groups", a phone number or a name.`;

const ORDINAL_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};

/** The item numbers a message names itself: digits ("2", "#2", "2nd") and ordinal words ("the second one"). */
export function namedNumbers(text: string): Set<number> {
  const t = text.toLowerCase();
  // Standalone numbers only ("2", "#2", "2nd"), not amounts of time or percentages ("2 days ago", "5pm", "10%").
  const ITEM_NUMBER = /(?<![\p{L}\p{N}.:])#?(\d{1,3})(?:st|nd|rd|th)?(?![\p{L}\p{N}%]|[.:]\d|\s*(?:days?|hours?|hrs?|weeks?|mins?|minutes?|am|pm|%)(?![\p{L}]))/gu;
  const out = new Set([...t.matchAll(ITEM_NUMBER)].map((m) => Number(m[1])));
  for (const w of t.match(/\p{L}+/gu) ?? []) if (ORDINAL_WORDS[w]) out.add(ORDINAL_WORDS[w]!);
  return out;
}

/**
 * The number after one of the given words ("rule 2", "rule no. 2", "#2"), else the message's only standalone
 * number; 'many' when the message names more than one (these commands take one target at a time).
 */
function numberAfter(text: string, words: string, extra?: RegExp): number | 'many' | null {
  const t = text.toLowerCase();
  const standalone = [...namedNumbers(t)].filter((n) => n > 0);
  if (standalone.length > 1) return 'many';
  const m = new RegExp(String.raw`(?:\b(?:${words})s?\s*(?:no\.?|num(?:ber)?)?\s*#?\s*|#)(\d{1,4})\b`).exec(t) ?? extra?.exec(t);
  if (m) return Number(m[1]) || null;
  return standalone.length === 1 ? standalone[0]! : null;
}

const groupNumber = (text: string): number | 'many' | null => numberAfter(text, 'group|grp');

/** A phone number as written ("+91 98765 43210"), when it has at least 7 digits. */
function phoneIn(text: string): string | null {
  for (const m of text.matchAll(/\+?\d[\d\s\-()]*\d/g)) {
    if (m[0].replace(/\D/g, '').length >= 7) return m[0].trim();
  }
  return null;
}

const AM_WORDS = /\b(?:morning|mornings|subah|subha|savere|savera|sakal|poddhuna|podduna|kaalai|kalai|am|a\.m\.?)\b/g;
const PM_WORDS = /\b(?:evening|evenings|night|nights|tonight|raat|rat|shaam|sham|sayantram|saayantram|malai|maalai|rathri|ratri|pm|p\.m\.?|afternoon)\b/g;
const NOON_WORDS = /\b(?:noon|midday|dopahar|dopehar|madhyaanam|madhiyam)\b/g;
/** Words that join two times ("6 and 8", "6 aur 8", "6, 8"): a qualifier never reaches across one. */
const JOINER = /\b(?:and|aur|mariyu|um|matrum)\b|[,&]/g;
type Qual = 'am' | 'pm' | 'noon';

/** The am / pm / noon words in a stretch of text, with where each starts and ends. */
function qualifiersIn(s: string): { q: Qual; start: number; end: number }[] {
  const out: { q: Qual; start: number; end: number }[] = [];
  for (const [re, q] of [[NOON_WORDS, 'noon'], [AM_WORDS, 'am'], [PM_WORDS, 'pm']] as const) {
    for (const m of s.matchAll(re)) out.push({ q, start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * The qualifier nearest to a number, looking after it up to the first joining word and before it back to
 * the last one ("shaam 6 aur subah 8": 6 is evening, 8 morning). `disagree` when both sides have a
 * different word ("subah 7 shaam"): the nearer one is used, but the reading is shown before acting.
 */
function nearestQualifier(before: string, after: string): { q: Qual | null; disagree: boolean } {
  const joinAfter = [...after.matchAll(JOINER)][0]?.index ?? after.length;
  const a = qualifiersIn(after.slice(0, joinAfter)).sort((x, y) => x.start - y.start)[0];
  const lastJoin = [...before.matchAll(JOINER)].at(-1);
  const from = lastJoin ? lastJoin.index + lastJoin[0].length : 0;
  const b = qualifiersIn(before.slice(from)).sort((x, y) => y.end - x.end)[0];
  if (!a || !b) return { q: a?.q ?? b?.q ?? null, disagree: false };
  const distAfter = a.start;
  const distBefore = before.length - from - b.end;
  return { q: distAfter <= distBefore ? a.q : b.q, disagree: a.q !== b.q };
}

/**
 * Times of day in a message. The am/pm word nearest each number decides ("7 in the morning", "9 night",
 * "morning digest at 7", "subah 7 baje"), never across a joining word. Only a bare hour from 1 to 7 is
 * guessed as pm ("at 9 and 7" → 09:00, 19:00); `guessed` says so, so the caller shows the times before acting.
 */
export function parseDigestTimes(text: string): { times: string[]; guessed: boolean } {
  const t = text.toLowerCase();
  const TIME = /(?<![\d:.])(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d%])/g;
  const UNIT = /^\s*(?:days?|hours?|hrs?|h\b|mins?|minutes?|weeks?|times?|digests?|x\b)/;
  const hits = [...t.matchAll(TIME)].filter((m) => m[3] || !UNIT.test(t.slice(m.index + m[0].length)));
  const out: string[] = [];
  let guessed = false;
  hits.forEach((m, i) => {
    const h = Number(m[1]);
    const mm = m[2] ?? '00';
    const after = t.slice(m.index + m[0].length, hits[i + 1]?.index ?? t.length);
    const before = t.slice(i > 0 ? hits[i - 1]!.index + hits[i - 1]![0].length : 0, m.index);
    let q: Qual | null;
    if (m[3]) q = m[3].startsWith('a') ? 'am' : 'pm';
    else {
      const near = nearestQualifier(before, after);
      q = near.q;
      if (near.disagree) guessed = true;
    }
    let raw: string;
    if (q === 'noon') raw = h === 12 ? `12:${mm}` : `${h}:${mm} pm`;
    else if (q && h >= 1 && h <= 12) raw = `${h}:${mm} ${q}`;
    else raw = !m[2] && h >= 1 && h <= 7 ? `${h + 12}:00` : `${h}:${mm}`;
    // No am/pm word for an hour that could be either: show the reading before acting on it.
    if (!q && h >= 1 && h <= 12) guessed = true;
    const n = normalizeTime(raw);
    if (n && !out.includes(n)) out.push(n);
  });
  if (hits.length === 0 && new RegExp(NOON_WORDS.source).test(t)) out.push('12:00');
  return { times: out.sort().slice(0, MAX_DIGEST_TIMES), guessed };
}

export const digestTimes = (text: string): string[] => parseDigestTimes(text).times;

/** Words for one half of the day's digest ("morning digest", "shaam wala") — these change that digest only. */
const HALF_OF_DAY = /\b(?:morning|evening|night|subah|subha|shaam|sham|raat|poddhuna|podduna|sayantram|saayantram|kaalai|kalai|maalai|malai)\b/;
/** "move / change / shift … to 8pm": moves one digest. */
const MOVE_TO = /\b(?:move|moving|change|shift|push|make)\b.*\bto\b/;
/** "only at 8pm", "just one at 9": the times given are the whole schedule. */
const ONLY = /\b(?:only|just|sirf|bas|maatrame|mattum)\b/;
const isPm = (t: string): boolean => t >= '12:00';

/**
 * The new digest schedule. When the message is about one half of the day or moves a digest, each new time
 * replaces the current time in the same half of the day (am / pm) and the other times stay; otherwise the
 * times given are the new schedule.
 */
export function newDigestTimes(text: string, given: readonly string[], current: readonly string[]): string[] {
  const t = text.toLowerCase();
  if (!current.length || ONLY.test(t) || !(HALF_OF_DAY.test(t) || MOVE_TO.test(t))) return [...given];
  const out = [...current];
  const replaced = new Set<number>();
  for (const g of given) {
    if (out.includes(g)) continue;
    const i = out.findIndex((c, j) => !replaced.has(j) && isPm(c) === isPm(g));
    if (i >= 0) { out[i] = g; replaced.add(i); } else out.push(g);
  }
  return [...new Set(out)].sort().slice(0, MAX_DIGEST_TIMES);
}

function digestLength(text: string): 'short' | 'medium' | 'long' | null {
  const t = text.toLowerCase();
  if (/\b(?:medium|normal|moderate)\b/.test(t)) return 'medium';
  if (/\b(?:short|shorter|shrt|brief|chhota|chota|less|cut|smaller|concise|compact)\b/.test(t)) return 'short';
  if (/\b(?:long|longer|detailed|details?|more|full|bada|bigger)\b/.test(t)) return 'long';
  return null;
}

const TODAY_WORDS = /\b(?:aaj|ivvala|ivala|inniku|innaiku|today)\b/i;
const YESTERDAY_WORDS = /\b(?:kal|ninna|nethu|yesterday)\b/i;

function digestWindow(text: string, ctx: ParamCtx): number | null {
  const w = namedWindow(text, ctx);
  if (w) return w.sinceHours;
  const sctx = { now: ctx.now, timezone: ctx.timezone, clarificationPending: false };
  if (YESTERDAY_WORDS.test(text)) return parseWindow('yesterday', sctx);
  if (TODAY_WORDS.test(text)) return parseWindow('today', sctx);
  return null;
}

const LABEL_RE = /\b(?:(not|isn'?t|aren'?t|no)\s+(?:a\s+|an\s+)?)?(lead|urgent|important|spam|request)\b/;
function itemLabel(text: string): string | null {
  const m = LABEL_RE.exec(text.toLowerCase().replace(/[‘’]/g, "'"));
  if (!m) return null;
  const word = m[2]!;
  if (!m[1]) return word;
  return word === 'lead' ? 'not a lead' : `not ${word}`;
}

const TAG_LABELS: [RegExp, z.infer<typeof ContactLabel>][] = [
  [/\bclients?\b/i, 'client'], [/\bleads?\b/i, 'lead'], [/\bvip\b/i, 'vip'],
  [/\b(?:team|staff|employee)\b/i, 'team'], [/\bfamily\b/i, 'family'],
];
const TAG_FILLER = new Set([
  'save', 'tag', 'as', 'is', 'a', 'an', 'my', 'mark', 'label', 'contact', 'number', 'no', 'the', 'pls', 'please',
  'add', 'put', 'this', 'that', 'phone', 'ph', 'to', 'under', 'set', 'and', 'of', 'in', 'he', 'she', 's',
  'client', 'clients', 'lead', 'leads', 'vip', 'team', 'staff', 'employee', 'family',
]);

/** A name only when it is plainly the leftover of "save Priya 98… as client". */
function tagName(text: string, phone: string): string | null {
  const words = text.replace(phone, ' ').match(/[\p{L}]+/gu) ?? [];
  const left = words.filter((w) => !TAG_FILLER.has(w.toLowerCase()));
  return left.length >= 1 && left.length <= 3 ? left.join(' ') : null;
}

// ---------- LLM extraction (only when the deterministic parse can't fill a required field) ----------

const str = z.string().nullish().catch(null).transform((s) => (s ?? '').trim());
const PARAM_SCHEMAS = {
  track_group: z.object({
    index: z.preprocess((v) => (typeof v === 'string' && /^\s*#?\d+\s*$/.test(v) ? Number(v.replace(/\D/g, '')) : v),
      z.number().int().positive().nullish()).catch(null),
    client: str, purpose: str,
  }),
  tag: z.object({
    phone: str, name: str, label: ContactLabel.nullish().catch(null),
    people: z.array(z.object({ name: str, role: str })).nullish().catch(null),
  }),
  mute: z.object({ target: str }),
  unmute: z.object({ target: str }),
} as const;
type Params<I extends ParamIntent> = z.infer<(typeof PARAM_SCHEMAS)[I]>;

/** The intent's fields from a small LLM call; null when the model's output is unusable. Transport errors propagate. */
async function extract<I extends ParamIntent>(intent: I, text: string, ctx: ParamCtx): Promise<Params<I> | null> {
  const { system, user } = buildIntentParamsPrompt(intent, text);
  try {
    return await ctx.llm.json({ system, user, schema: PARAM_SCHEMAS[intent] as unknown as z.ZodType<Params<I>>, priority: 'ask', size: 'understand' });
  } catch (e) {
    if (e instanceof LlmFormatError || e instanceof z.ZodError) return null;
    throw e;
  }
}

async function trackGroup(text: string, ctx: ParamCtx): Promise<IntentResult> {
  const g = groupNumber(text);
  let index = g === 'many' ? null : g;
  let client = '';
  let purpose = '';
  const m = /\b(?:for|as)\s+(?:the\s+)?(?:client\s+)?(.+?)[\s.!]*$/i.exec(text.replace(/\s+/g, ' '));
  if (m) {
    const [c, ...rest] = m[1]!.split(',');
    client = (c ?? '').replace(/\s+(?:pls|please)$/i, '').trim();
    purpose = rest.join(',').replace(/\s+(?:pls|please)$/i, '').trim();
  }
  if (index === null || !client) {
    const p = await extract('track_group', text, ctx);
    index ??= p?.index ?? null;
    if (!client) { client = p?.client ?? ''; purpose = p?.purpose ?? purpose; }
  }
  if (index === null) return { needs: GROUP_NUMBER_Q };
  if (!client) return { needs: CLIENT_Q };
  return { t: 'command', cmd: { type: 'track_group', index, client, purpose } };
}

async function muteTarget(verb: 'mute' | 'unmute', text: string, ctx: ParamCtx): Promise<IntentResult> {
  const phone = phoneIn(text);
  const group = phone ? null : groupNumber(text);
  if (group === 'many') return { needs: ONE_AT_A_TIME };
  let target = phone ?? group?.toString() ?? '';
  if (!target) target = (await extract(verb, text, ctx))?.target ?? '';
  if (!target) return { needs: targetQ(verb) };
  return { t: 'command', cmd: { type: verb, target } };
}

/**
 * With a phone number in the text: one contact by number (the role read from "… is my designer"). Without one:
 * people by name ("Ravi and Suresh are my team"), resolved against the saved contacts when the action runs; a
 * number the model reads into a message that has none is never used.
 */
async function tag(text: string, ctx: ParamCtx): Promise<IntentResult> {
  const phone = phoneIn(text);
  if (!phone) {
    let a = parseAssignment(text);
    if (!a) {
      const p = await extract('tag', text, ctx);
      const people = (p?.people ?? []).filter((x) => x.name).map((x) => (x.role ? { name: x.name, role: x.role } : { name: x.name }));
      if (people.length === 0 && p?.name) people.push({ name: p.name });
      a = people.length ? { people, label: p?.label ?? null } : null;
    }
    return a ? { t: 'assign', people: a.people, label: a.label } : { needs: NAME_Q };
  }
  const parsed = parseAssignment(text.replace(phone, ' '));
  const one = parsed?.people.length === 1 ? parsed.people[0]! : null;
  const role = one?.role;
  let label = TAG_LABELS.find(([re]) => re.test(text))?.[1] ?? parsed?.label ?? (role ? roleLabel(role) : null);
  let name = one?.name ?? (label ? tagName(text, phone) : null);
  if (!label || !name) {
    const p = await extract('tag', text, ctx);
    label ??= p?.label ?? null;
    name ??= p?.name || null;
  }
  if (!name) return { needs: NAME_Q };
  if (!label) return { needs: LABEL_Q };
  return { t: 'command', cmd: { type: 'tag', phone, name, label, ...(role ? { role } : {}) } };
}

const NUM = String.raw`#?\d{1,3}(?:st|nd|rd|th)?`;
const NUM_LIST = String.raw`${NUM}(?:(?:\s*,\s*|\s+and\s+|\s*&\s*|\s+(?:aur|um|mariyu|and)\s+|\s+)${NUM})*`;
/** Forms that name digest items: a leading or trailing number (list), "#2", "item/no./number 2", "2nd", ordinal words. */
const ITEM_REFS: RegExp[] = [
  new RegExp(String.raw`^\s*(${NUM_LIST})(?![\p{L}\p{N}%.:]|\s*(?:days?|hours?|hrs?|weeks?|mins?|minutes?|am|pm|kg|rs|%)\b)`, 'gu'),
  new RegExp(String.raw`(?<![\p{L}\p{N}.:,₹$])(${NUM_LIST})\s*[.!?]*\s*$`, 'gu'),
  new RegExp(String.raw`\b(?:items?|nos?\.?|numbers?|num)\s*(${NUM_LIST})(?![\p{L}\p{N}])`, 'gu'),
  // right after an item verb: "mark 2 as done", "done 2 and 3 pls", "show 4"
  new RegExp(String.raw`\b(?:mark|done|close|show|open|finished|handled|sorted)\s+(${NUM_LIST})(?![\p{L}\p{N}%.:])`, 'gu'),
  new RegExp(String.raw`#(\d{1,3})\b`, 'gu'),
  new RegExp(String.raw`\b(\d{1,3})(?:st|nd|rd|th)\b`, 'gu'),
  new RegExp(String.raw`\b(${Object.keys(ORDINAL_WORDS).join('|')})\b`, 'gu'),
];
/** Words that say what to do with an item (in any of the owner's languages), not which item. */
const ITEM_FILLER = new Set([
  'aipoyindi', 'aipoyayi', 'ayipoyindi', 'ayipoyayi', 'mudinjiduchu', 'mudinjathu', 'mudinjidichu', 'mudinjidhu', 'gaya', 'gaye',
  'hogaya', 'hogaye', 'chupinchu', 'enti', 'kaattu', 'enna', 'dikhao', 'kya', 'hai', 'looks', 'seems', 'show', 'details',
  'detail', 'open', 'all', 'are', 'pls', 'please', 'yaar', 'now', 'also', 'both', 'items', 'number', 'numbers', 'these',
  'those', 'them', 'its', 'has', 'have', 'been', 'already', 'kar', 'karo', 'diya', 'cheyyi', 'okay', 'tick', 'off', 'close',
  'bhi', 'aur', 'just', 'whats', 'see', 'tell', 'about', 'actually', 'really', 'definitely', 'mariyu', 'was', 'were',
  'taken', 'care', 'dealt', 'nahi', 'isnt', 'label', 'flag', 'tag', 'treat', 'more', 'info', 'full', 'expand', 'poora',
  'message', 'msg', 'kaam', 'hot',
]);

/**
 * The digest item numbers a message names in item-reference form, or null when it names none or still
 * describes something ("sharma sent the 2 invoices, mark done"): those go to description matching.
 */
export function itemNumbers(text: string, label?: string): number[] | null {
  let t = text.toLowerCase().replace(/[‘’]/g, "'");
  const found: { at: number; n: number }[] = [];
  for (const re of ITEM_REFS) {
    re.lastIndex = 0;
    for (const m of t.matchAll(re)) {
      const span = m[1]!;
      const at = m.index + m[0].indexOf(span);
      const nums = ORDINAL_WORDS[span] ? [ORDINAL_WORDS[span]!] : (span.match(/\d+/g) ?? []).map(Number);
      nums.forEach((n, i) => found.push({ at: at + i, n }));
      t = t.slice(0, at) + ' '.repeat(span.length) + t.slice(at + span.length);
    }
  }
  const numbers = [...new Set(found.sort((x, y) => x.at - y.at).map((f) => f.n))].filter((n) => n > 0);
  if (numbers.length === 0) return null;
  const left = [...contentWords(descriptiveText(t, label))].filter((w) => !ITEM_FILLER.has(w) && !/\d/.test(w));
  return left.length ? null : numbers;
}

function items(text: string, verb: ItemVerb): IntentResult {
  const numbers = itemNumbers(text, verb.kind === 'label' ? verb.label : undefined);
  if (!numbers) return null; // a description ("the Priya one") is matched by the understand step
  const confirm = verb.kind === 'done' && numbers.length > 1;
  return confirm ? { t: 'items', numbers, verb, confirm } : { t: 'items', numbers, verb };
}

export const andList = (xs: readonly (string | number)[]): string =>
  xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;

/**
 * The parameters an action was read with, for "I think you want to … (09:00 and 19:00) — is that right?".
 * Null when there is nothing to show, or the action shows its own details in a confirmation (forget, mute, untrack).
 */
export function paramSummary(a: OwnerAction): string | null {
  switch (a.t) {
    case 'digest': return a.sinceHours === undefined ? null : `last ${a.sinceHours} hours`;
    case 'items': {
      const which = `${a.numbers.length === 1 ? 'item' : 'items'} ${andList(a.numbers)}`;
      return a.verb.kind === 'label' ? `${which}: ${a.verb.label}` : which;
    }
    case 'calls': return a.label;
    case 'assign': {
      const who = andList(a.people.map((p) => (p.role ? `${p.name} (${p.role})` : p.name)));
      return a.label ? `${who}, ${a.label}` : who;
    }
    case 'tag_contact': return [a.name, a.label, a.role].filter(Boolean).join(', ');
    case 'command': {
      const c = a.cmd;
      switch (c.type) {
        case 'set_digest': return [c.times?.length ? andList(c.times) : null, c.maxLength ?? null].filter(Boolean).join(', ') || null;
        case 'track_group': return `group ${c.index} for ${c.client}${c.purpose ? `, ${c.purpose}` : ''}`;
        case 'unmute': return c.target;
        case 'tag': return [c.name, c.phone, c.label, c.role].filter(Boolean).join(', ');
        default: return null;
      }
    }
    default: return null;
  }
}

export async function toAction(intent: IntentId, text: string, ctx: ParamCtx): Promise<IntentResult> {
  switch (intent) {
    case 'show_learned': return { t: 'show_learned' };
    case 'list_groups': return { t: 'list_groups' };
    case 'whos_who': return { t: 'whos_who' };
    case 'help': return { t: 'help' };
    case 'undo': return { t: 'undo' };
    case 'confirm': return { t: 'confirm' };
    case 'cancel': return { t: 'cancel' };
    case 'pause': case 'resume': case 'end_trial': return { t: 'command', cmd: { type: intent } };
    case 'forget_rule': {
      const id = numberAfter(text, 'rule');
      if (id === 'many') return { needs: ONE_AT_A_TIME };
      return id === null ? { needs: RULE_NUMBER_Q } : { t: 'command', cmd: { type: 'forget_rule', id } };
    }
    case 'forget_example': {
      const id = numberAfter(text, 'example|eg|ex', /\be(\d{1,4})\b/);
      if (id === 'many') return { needs: ONE_AT_A_TIME };
      return id === null ? { needs: EXAMPLE_NUMBER_Q } : { t: 'command', cmd: { type: 'forget_example', id } };
    }
    case 'untrack_group': {
      const index = groupNumber(text);
      if (index === 'many') return { needs: ONE_AT_A_TIME };
      return index === null ? { needs: GROUP_NUMBER_Q } : { t: 'command', cmd: { type: 'untrack_group', index } };
    }
    case 'track_group': return trackGroup(text, ctx);
    case 'mute': case 'unmute': return muteTarget(intent, text, ctx);
    case 'tag': return tag(text, ctx);
    case 'digest_times': {
      const given = digestTimes(text);
      if (!given.length) return { needs: TIMES_Q };
      return { t: 'command', cmd: { type: 'set_digest', times: newDigestTimes(text, given, ctx.digestTimes ?? []) } };
    }
    case 'digest_length': {
      const maxLength = digestLength(text);
      return maxLength ? { t: 'command', cmd: { type: 'set_digest', maxLength } } : { needs: LENGTH_Q };
    }
    case 'digest_now': {
      const h = digestWindow(text, ctx);
      return h === null ? { t: 'digest' } : { t: 'digest', sinceHours: h };
    }
    case 'items_done': return items(text, { kind: 'done' });
    case 'items_show': return items(text, { kind: 'show' });
    case 'items_label': {
      const label = itemLabel(text);
      return label ? items(text, { kind: 'label', label }) : null;
    }
    case 'missed_calls': return { t: 'calls', ...callWindow(text, ctx) };
    case 'teach_rule': return { t: 'feedback', text };
    case 'about_me': return { t: 'persona', text };
    case 'question': return { t: 'question', text };
  }
}
