// Pure, LLM-free matcher for the owner's most common phrasings. Anything that is
// a question or a general statement returns null so the understand step handles it.
import type { Command } from '../commands/commands.js';

export type ItemVerb =
  | { kind: 'show' }
  | { kind: 'done' }
  | { kind: 'label'; label: string }
  | { kind: 'question'; text: string };

export type Shortcut =
  | { t: 'confirm' }
  | { t: 'cancel' }
  | { t: 'undo' }
  | { t: 'help' }
  | { t: 'digest'; sinceHours?: number }
  | { t: 'list_groups' }
  | { t: 'show_learned' }
  /** "who's who", "show my contacts": the numbered list of people to tag. */
  | { t: 'whos_who' }
  | { t: 'choose'; option: number }
  | { t: 'items'; numbers: number[]; verb: ItemVerb }
  /** "thanks", "ok", "👍": nothing to do, nothing to send. */
  | { t: 'ack' }
  /** A numbered command ("forget rule 2", "track group 3 for Sharma", "mute 4"), mapped straight to its Command. */
  | { t: 'command'; cmd: Command }
  /** "here's more about me: …" — merged into the profile. */
  | { t: 'persona'; text: string };

export interface ShortcutCtx {
  now: number;
  timezone: string;
  clarificationPending: boolean;
  /** A yes/no confirmation is waiting: "ok" means yes. Without one (and no clarification), "ok" is an acknowledgement. */
  confirmPending?: boolean;
}

const MIN_HOURS = 1;
const MAX_HOURS = 720;
const FILLER = /^(?:please|pls|can you|could you|send me|give me|show me the|ok)\s+/;

function normalise(text: string): string {
  let t = text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}️‍]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  t = t.replace(/[\s.!?,;:]+$/, '');
  for (;;) {
    const m = FILLER.exec(t);
    if (!m) break;
    t = t.slice(m[0].length).trim();
  }
  return t.replace(/\s+(?:please|pls)$/, '').trim();
}

const clamp = (h: number) => Math.min(MAX_HOURS, Math.max(MIN_HOURS, h));

function hoursSinceLocalMidnight(now: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const seconds = get('hour') * 3600 + get('minute') * 60 + get('second');
  return Math.ceil(seconds / 3600);
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY_SHORT = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** 0 (Sunday) … 6 (Saturday), in the owner's timezone. */
function localWeekday(now: number, timezone: string): number {
  const w = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(new Date(now)).toLowerCase();
  return WEEKDAY_SHORT.indexOf(w.slice(0, 3));
}

export function parseWindow(s: string, ctx: ShortcutCtx): number | null {
  s = s.replace(/^(?:for|of|from|over)\s+/, '').replace(/^the\s+/, '');
  const today = () => hoursSinceLocalMidnight(ctx.now, ctx.timezone);
  if (s === 'today' || s === 'this morning' || s === 'since this morning' || s === 'since today') return clamp(today());
  if (s === 'yesterday' || s === 'since yesterday') return clamp(today() + 24);
  const since = /^since\s+(?:last\s+)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)[a-z]*$/.exec(s);
  if (since) {
    const target = WEEKDAY_SHORT.indexOf(since[1]!.slice(0, 3));
    if (target < 0 || !WEEKDAYS[target]!.startsWith(s.replace(/^since\s+(?:last\s+)?/, ''))) return null;
    // The most recent past occurrence of that weekday (today's weekday = since today 00:00).
    const back = (localWeekday(ctx.now, ctx.timezone) - target + 7) % 7;
    return clamp(today() + back * 24);
  }
  if (s === 'this week' || s === 'weekly' || s === 'week') return 168;
  const m = /^(?:last|past)\s+(\d{1,4})\s+(hours?|hrs?|h|days?|d|weeks?|w)$/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2]![0];
  return clamp(n * (u === 'h' ? 1 : u === 'd' ? 24 : 168));
}

const L = String.raw`(#?\d{1,3}(?:(?:\s*,\s*|\s+and\s+|\s*&\s*|\s+)#?\d{1,3})*)`;
const parseNumbers = (s: string): number[] => [...new Set((s.match(/\d+/g) ?? []).map(Number))].filter((n) => n > 0);
const items = (nums: string, verb: ItemVerb): Shortcut | null => {
  const numbers = parseNumbers(nums);
  return numbers.length ? { t: 'items', numbers, verb } : null;
};

const DONE = 'done|handled|finished|sorted|replied|dealt with';
const LABEL_WORDS = 'lead|urgent|important|spam';
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3 };

const ACK = String.raw`(?:thanks|thank you|thank u|thanks a lot|thank you so much|thanks so much|many thanks|thx|ty|great|cool|nice|noted|got it|ok|okay|perfect|alright|all right)`;

/**
 * "here's more about me: …" (or "here is more about me …"), or "about me: …" / "more about me: …" with a
 * colon, followed by at least 3 words — a self-description to merge. Never a question ("about me being
 * late — did Kumar complain?") or a passing phrase ("more about me later"). The whole message is kept
 * (it is stored verbatim with the persona).
 */
function personaShortcut(text: string): Shortcut | null {
  if (text.includes('?')) return null;
  const t = text.replace(/[‘’]/g, "'");
  const m = /^\s*(?:here'?s|here\s+is)\s+(?:some\s+)?more\s+about\s+me(?:\s*[:\-–—]\s*|\s+)([\s\S]+)$/i.exec(t)
    ?? /^\s*(?:more\s+)?about\s+me\s*:\s*([\s\S]+)$/i.exec(t);
  if (!m) return null;
  const words = m[1]!.match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length >= 3 ? { t: 'persona', text: text.trim() } : null;
}

/** Emoji that acknowledge ("👍", "🙏"); any other emoji-only message is not an acknowledgement. */
const ACK_EMOJI = /^[\s.!,👍🙏👌✅❤😊🙂\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]+$/u;
/** Emoji that say no ("❌", "👎"): a cancel when something is waiting for an answer. */
const NO_EMOJI = /^[\s.!,❌👎✖🚫\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]+$/u;

/**
 * Commands that carry a number of their own (a rule, an example, a group from "list my groups"), which
 * would otherwise be read as digest item numbers. `t` is the normalised text; `raw` keeps the client's casing.
 */
function commandShortcut(t: string, raw: string): Shortcut | null {
  const cmd = (c: Command): Shortcut => ({ t: 'command', cmd: c });
  let m: RegExpExecArray | null;
  if ((m = /^(?:forget|remove|delete)\s+(?:the\s+)?rule\s+#?(\d{1,4})$/.exec(t))) return cmd({ type: 'forget_rule', id: Number(m[1]) });
  if ((m = /^(?:forget|remove|delete)\s+(?:the\s+)?(?:example\s+#?e?|#?e)(\d{1,4})$/.exec(t))) return cmd({ type: 'forget_example', id: Number(m[1]) });
  if ((m = /^(?:untrack|stop tracking)\s+(?:group\s+)?#?(\d{1,3})$/.exec(t))) return cmd({ type: 'untrack_group', index: Number(m[1]) });
  if ((m = /^(mute|unmute)\s+(?:group\s+)?#?(\d{1,3})$/.exec(t))) return cmd({ type: m[1] as 'mute' | 'unmute', target: m[2]! });
  if (/^pause(?: (?:the |my )?digests?)?$/.test(t)) return cmd({ type: 'pause' });
  if (/^resume(?: (?:the |my )?digests?)?$/.test(t)) return cmd({ type: 'resume' });
  if (/^end(?: the)? trial(?: mode)?$/.test(t)) return cmd({ type: 'end_trial' });
  if (/^track\s/.test(t)) {
    const r = /^\s*track\s+(?:group\s+)?#?(\d{1,3})\s+(?:as|for)\s+(.+?)[\s.!]*$/i.exec(raw.replace(/\s+/g, ' '));
    if (!r) return null;
    const [client, ...rest] = r[2]!.split(',');
    const purpose = rest.join(',').trim();
    if (!client!.trim()) return null;
    return cmd({ type: 'track_group', index: Number(r[1]), client: client!.trim(), purpose });
  }
  return null;
}

// "what have you learned", "what have learned", "my rules", "what have I taught you" — tolerant of
// missing words and typos: a short message made only of these words, naming learning or rules.
const LEARNED_TOPIC = new Set(['learn', 'learned', 'learnt', 'taught', 'rules', 'rule']);
const LEARNED_FILLER = new Set([
  'what', "what's", 'whats', 'show', 'me', 'list', 'tell', 'have', 'has', 'did', 'do', 'you', "you've", 'youve', 'u',
  'i', 'my', 'the', 'your', 'all', 'so', 'far', 'are', 'is', 'things', 'stuff', 'till', 'now', 'until', 'about',
]);
function asksWhatWasLearned(t: string): boolean {
  const words = t.toLowerCase().replace(/[?.!,]/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 7) return false;
  return words.some((w) => LEARNED_TOPIC.has(w)) && words.every((w) => LEARNED_TOPIC.has(w) || LEARNED_FILLER.has(w));
}

export function matchShortcut(text: string, ctx: ShortcutCtx): Shortcut | null {
  const t = normalise(text);
  // Nothing left once emoji, punctuation and filler are gone: only acknowledging emoji ("👍", "🙏") are an
  // acknowledgement; "❌"/"👎" answer a pending question with no; anything else ("?", "🤔") goes to understand.
  if (!t) {
    const raw = text.trim();
    if (!raw) return null;
    if (/[👍🙏👌✅❤😊🙂]/u.test(raw) && ACK_EMOJI.test(raw)) return { t: 'ack' };
    if (/[❌👎✖🚫]/u.test(raw) && NO_EMOJI.test(raw) && (ctx.clarificationPending || ctx.confirmPending)) return { t: 'cancel' };
    return null;
  }
  let m: RegExpExecArray | null;

  // A bare "ok" says yes only when something is waiting for a yes; otherwise it's just an acknowledgement.
  if (/^(?:ok|okay)$/.test(t) && !ctx.clarificationPending && !ctx.confirmPending) return { t: 'ack' };
  // Telugu (avunu, sare), Tamil (aama, sari) and Hindi (haan, ji haan) yes; vaddu / venam / nahi no.
  if (/^(?:yes|yeah|yep|yup|y|ok|okay|sure|confirm|do it|go ahead|yes do it|confirmed|avunu|sare|sari|aama|haan|haa|ji haan|haan ji)$/.test(t)) return { t: 'confirm' };
  if (/^(?:no|nope|n|cancel|don't|dont|do not|never mind|nevermind|stop|vaddu|venam|vendam|vendaam|nahi|nahin|nahi ji)$/.test(t)) return { t: 'cancel' };
  if (/^undo(?: that| it| last)?$/.test(t)) return { t: 'undo' };
  if (/^(?:help|what can you do|what do you do)$/.test(t)) return { t: 'help' };
  if (new RegExp(`^${ACK}(?:[\\s,&]+(?:and\\s+)?${ACK})*$`).test(t)) return { t: 'ack' };

  const persona = personaShortcut(text);
  if (persona) return persona;
  const cmd = commandShortcut(t, text);
  if (cmd) return cmd;

  if (/^(?:list|show)(?: me)?(?: my| the| all)? groups$/.test(t)) return { t: 'list_groups' };
  if (asksWhatWasLearned(t)) return { t: 'show_learned' };
  if (/^(?:who'?s|who is) who$|^(?:show|list)(?: me)?(?: my| all(?: my)?)? contacts$/.test(t)) return { t: 'whos_who' };

  // Digest
  if (/^(?:send )?(?:the |a |my )?(?:digest|summary)(?: now)?$/.test(t) && t !== 'summary') return { t: 'digest' };
  if (t === 'weekly digest') return { t: 'digest', sinceHours: 168 };
  if ((m = /^(?:send )?(?:the |a |my )?(?:digest|summary)(?: (?:of|for))?\s+(.+)$/.exec(t))) {
    const h = parseWindow(m[1]!, ctx);
    return h === null ? null : { t: 'digest', sinceHours: h };
  }
  if ((m = /^(.+?)\s+(?:digest|summary)$/.exec(t))) {
    const h = parseWindow(m[1]!, ctx);
    if (h !== null) return { t: 'digest', sinceHours: h };
  }

  // Bare number / ordinal
  if (/^#?\d{1,3}$/.test(t)) {
    const n = Number(t.replace('#', ''));
    if (n < 1) return null;
    return ctx.clarificationPending
      ? { t: 'choose', option: n }
      : { t: 'items', numbers: [n], verb: { kind: 'show' } };
  }
  if (ctx.clarificationPending && (m = /^(?:the )?(first|second|third)(?: one)?$/.exec(t))) {
    return { t: 'choose', option: ORDINALS[m[1]!]! };
  }

  // Items
  if ((m = new RegExp(`^${L}\\s+(?:(?:is|are)\\s+)?(?:all\\s+)?(?:${DONE})$`).exec(t))) return items(m[1]!, { kind: 'done' });
  if ((m = new RegExp(`^(?:mark\\s+)?(?:done|handled|finished|replied to|replied|dealt with)\\s+${L}$`).exec(t))) return items(m[1]!, { kind: 'done' });
  if ((m = new RegExp(`^mark\\s+${L}\\s+(?:as\\s+)?(?:${DONE})$`).exec(t))) return items(m[1]!, { kind: 'done' });
  if ((m = new RegExp(`^(?:show|show me|open|details|detail|details of|what's|whats|what is)\\s+${L}$`).exec(t))) return items(m[1]!, { kind: 'show' });
  if ((m = new RegExp(`^${L}\\s+(?:(?:is|are)\\s+)?(not\\s+|isn't\\s+|isnt\\s+|aren't\\s+)?(a\\s+)?(${LABEL_WORDS})$`).exec(t))) {
    const neg = !!m[2];
    const word = m[4]!;
    // "2 urgent" without is/not is too bare to be safe, but "is" form handled above; accept it.
    const label = word === 'lead' ? (neg ? 'not a lead' : 'lead') : neg ? `not ${word}` : word;
    return items(m[1]!, { kind: 'label', label });
  }
  return null;
}
