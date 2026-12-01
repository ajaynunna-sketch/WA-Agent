// Pure, LLM-free matcher for the owner's most common phrasings. Anything that is
// a question or a general statement returns null so the understand step handles it.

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
  | { t: 'choose'; option: number }
  | { t: 'items'; numbers: number[]; verb: ItemVerb };

export interface ShortcutCtx {
  now: number;
  timezone: string;
  clarificationPending: boolean;
}

const MIN_HOURS = 1;
const MAX_HOURS = 720;
const FILLER = /^(?:please|pls|can you|could you|send me|give me|show me the|ok)\s+/;

function normalise(text: string): string {
  let t = text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[\p{Extended_Pictographic}️‍]/gu, '')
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

function parseWindow(s: string, ctx: ShortcutCtx): number | null {
  s = s.replace(/^(?:for|of|from|over)\s+/, '').replace(/^the\s+/, '');
  if (s === 'today') return clamp(hoursSinceLocalMidnight(ctx.now, ctx.timezone));
  if (s === 'yesterday') return clamp(hoursSinceLocalMidnight(ctx.now, ctx.timezone) + 24);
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

export function matchShortcut(text: string, ctx: ShortcutCtx): Shortcut | null {
  const t = normalise(text);
  if (!t) return null;
  let m: RegExpExecArray | null;

  if (/^(?:yes|yeah|yep|yup|y|ok|okay|sure|confirm|do it|go ahead|yes do it|confirmed)$/.test(t)) return { t: 'confirm' };
  if (/^(?:no|nope|n|cancel|don't|dont|do not|never mind|nevermind|stop)$/.test(t)) return { t: 'cancel' };
  if (/^undo(?: that| it| last)?$/.test(t)) return { t: 'undo' };
  if (/^(?:help|what can you do|what do you do)$/.test(t)) return { t: 'help' };

  if (/^(?:list|show)(?: me)?(?: my| the| all)? groups$/.test(t)) return { t: 'list_groups' };
  if (/^(?:what (?:have|did) you (?:learned|learnt|learn)|(?:show|tell)(?: me)? what you(?:'ve| have) (?:learned|learnt))$/.test(t)) return { t: 'show_learned' };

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
