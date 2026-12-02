// Turns a matched intent plus the owner's own words into one action: the parameters are read
// deterministically first (numbers, times, windows, labels); a tiny per-intent LLM call fills only what
// a few intents (track a group, tag a contact, mute/unmute) still miss. A required field that is still
// missing becomes one plain question.
import { z } from 'zod';
import { LlmFormatError } from '../llm/client.js';
import { buildIntentParamsPrompt, type ParamIntent } from '../llm/prompts.js';
import { ContactLabel } from '../profile/profile.js';
import { normalizeTime, MAX_DIGEST_TIMES } from '../onboarding/interview.js';
import type { LlmClient } from '../types.js';
import type { IntentId } from './intent-bank.js';
import { callWindow, namedWindow } from './calls.js';
import { parseWindow, type ItemVerb } from './shortcuts.js';
import type { OwnerAction } from './types.js';

export interface ParamCtx { llm: LlmClient; now: number; timezone: string }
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

/** The number after one of the given words ("rule 2", "rule no. 2", "#2"), else the message's only standalone number. */
function numberAfter(text: string, words: string, extra?: RegExp): number | null {
  const t = text.toLowerCase();
  const m = new RegExp(String.raw`(?:\b(?:${words})s?\s*(?:no\.?|num(?:ber)?)?\s*#?\s*|#)(\d{1,4})\b`).exec(t) ?? extra?.exec(t);
  if (m) return Number(m[1]) || null;
  const all = [...namedNumbers(t)];
  return all.length === 1 && all[0]! > 0 ? all[0]! : null;
}

const groupNumber = (text: string): number | null => numberAfter(text, 'group|grp');

/** A phone number as written ("+91 98765 43210"), when it has at least 7 digits. */
function phoneIn(text: string): string | null {
  for (const m of text.matchAll(/\+?\d[\d\s\-()]*\d/g)) {
    if (m[0].replace(/\D/g, '').length >= 7) return m[0].trim();
  }
  return null;
}

/** Times of day in a message; a bare hour from 1 to 7 is read as pm ("at 9 and 7" → 09:00, 19:00). */
export function digestTimes(text: string): string[] {
  const t = text.toLowerCase();
  const out: string[] = [];
  const TIME = /(?<![\d:.])(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?![\d%])/g;
  for (const m of t.matchAll(TIME)) {
    const rest = t.slice(m.index + m[0].length);
    if (!m[3] && /^\s*(?:days?|hours?|hrs?|h\b|mins?|minutes?|weeks?|times?|digests?|x\b)/.test(rest)) continue;
    const ap = m[3]?.replace(/\./g, '');
    let raw = `${m[1]}${m[2] ? `:${m[2]}` : ''}${ap ? ` ${ap}` : ''}`;
    const h = Number(m[1]);
    if (!ap && h >= 1 && h <= 7) raw = `${h + 12}:${m[2] ?? '00'}`;
    const n = normalizeTime(raw);
    if (n && !out.includes(n)) out.push(n);
  }
  return out.sort().slice(0, MAX_DIGEST_TIMES);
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
  tag: z.object({ phone: str, name: str, label: ContactLabel.nullish().catch(null) }),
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
  let index = groupNumber(text);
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
  let target = phoneIn(text) ?? groupNumber(text)?.toString() ?? '';
  if (!target) target = (await extract(verb, text, ctx))?.target ?? '';
  if (!target) return { needs: targetQ(verb) };
  return { t: 'command', cmd: { type: verb, target } };
}

async function tag(text: string, ctx: ParamCtx): Promise<IntentResult> {
  let phone = phoneIn(text);
  let label = TAG_LABELS.find(([re]) => re.test(text))?.[1] ?? null;
  let name = phone && label ? tagName(text, phone) : null;
  if (!phone || !label || !name) {
    const p = await extract('tag', text, ctx);
    if (!phone && p?.phone && p.phone.replace(/\D/g, '').length >= 7) phone = p.phone;
    label ??= p?.label ?? null;
    name ??= p?.name || null;
  }
  if (!phone) return { needs: PHONE_Q };
  if (!name) return { needs: NAME_Q };
  if (!label) return { needs: LABEL_Q };
  return { t: 'command', cmd: { type: 'tag', phone, name, label } };
}

function items(text: string, verb: ItemVerb): IntentResult {
  const numbers = [...namedNumbers(text)].filter((n) => n > 0);
  if (numbers.length === 0) return null; // a description ("the Priya one") is matched by the understand step
  const confirm = verb.kind === 'done' && numbers.length > 1;
  return confirm ? { t: 'items', numbers, verb, confirm } : { t: 'items', numbers, verb };
}

export async function toAction(intent: IntentId, text: string, ctx: ParamCtx): Promise<IntentResult> {
  switch (intent) {
    case 'show_learned': return { t: 'show_learned' };
    case 'list_groups': return { t: 'list_groups' };
    case 'help': return { t: 'help' };
    case 'undo': return { t: 'undo' };
    case 'confirm': return { t: 'confirm' };
    case 'cancel': return { t: 'cancel' };
    case 'pause': case 'resume': case 'end_trial': return { t: 'command', cmd: { type: intent } };
    case 'forget_rule': {
      const id = numberAfter(text, 'rule');
      return id === null ? { needs: RULE_NUMBER_Q } : { t: 'command', cmd: { type: 'forget_rule', id } };
    }
    case 'forget_example': {
      const id = numberAfter(text, 'example|eg|ex', /\be(\d{1,4})\b/);
      return id === null ? { needs: EXAMPLE_NUMBER_Q } : { t: 'command', cmd: { type: 'forget_example', id } };
    }
    case 'untrack_group': {
      const index = groupNumber(text);
      return index === null ? { needs: GROUP_NUMBER_Q } : { t: 'command', cmd: { type: 'untrack_group', index } };
    }
    case 'track_group': return trackGroup(text, ctx);
    case 'mute': case 'unmute': return muteTarget(intent, text, ctx);
    case 'tag': return tag(text, ctx);
    case 'digest_times': {
      const times = digestTimes(text);
      return times.length ? { t: 'command', cmd: { type: 'set_digest', times } } : { needs: TIMES_Q };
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
