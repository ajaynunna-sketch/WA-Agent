// The conversation layer: turns any owner message in the self-chat into one action.
// Order: pending clarification → shortcut (no LLM) → understand (one small LLM call) → dispatch.
import type { Db } from '../db/schema.js';
import { detectCallQuestion, missedCallsReply } from './calls.js';
import type { NormalizedMessage } from '../types.js';
import { clearPendingActions, digestEntries, getDigest, isSentByAgent, latestPendingAction } from '../db/repo.js';
import { answerQuestion } from '../ask/answer.js';
import { PENDING_TTL_MS, executeCommand, parseCommand, type Command, type CommandDeps } from '../commands/commands.js';
import { matchShortcut, type ItemVerb, type Shortcut } from './shortcuts.js';
import { contentWords, currentDigestRef, matchEntriesByText, type DigestRef } from './references.js';
import {
  CLARIFY_TTL_MS, askClarification, askItemNumber, pendingClarification, pickedNumber, resolveChoice,
  type Clarification, type ClarifyOption, type ItemPick,
} from './clarify.js';
import { executeItemAction } from './item-actions.js';
import { understand, type Understanding } from './understand.js';
import { learnFeedback } from './feedback.js';
import { HELP_TEXT } from './help.js';
import type { OwnerAction } from './types.js';

export type { OwnerAction } from './types.js';

export type ConversationDeps = CommandDeps & {
  now: () => number;
  /** Text of the last digest (or agent message) sent, the context for parsing a setting. */
  lastDigestText: () => string | null;
  /** Merges a self-description into the profile (persona). Without it, persona text is learned as feedback. */
  mergePersona?: (text: string) => Promise<string>;
};

export const NO_DIGEST_REPLY = 'I haven\'t sent you a digest yet — say "digest" to get one.';
export const NO_NUMBERS_REPLY = 'That digest doesn\'t have numbered items — say "digest" for a fresh one.';
export const WHICH_NUMBER = 'I couldn\'t tell which item you mean. Which number is it in the digest?';
export const PERSONA_PROMPT = 'Go ahead — send it in one message, like "here\'s more about me: I run a bakery and most orders come on WhatsApp".';
/** More description matches than this are still listed, up to this many. */
const MAX_MATCH_OPTIONS = 6;
/** Shortcuts that are clearly a new request: while a clarification is pending they run and replace it. */
const INTERRUPTS: ReadonlySet<Shortcut['t']> = new Set(['items', 'digest', 'ack', 'command', 'persona']);
const ORDINAL_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10,
};
const HELP_LINE = 'Or say "help" for examples.';
const MIN_HOURS = 1;
// The small model often labels questions as digest requests ("did anyone ask for an appointment in the
// last 2 days?"). A digest therefore runs only when the message itself asks for one; everything else is
// answered as a question. The worst case is a rare digest request answered as a search — "digest" always works.
const WINDOW_TAIL = String.raw`(?:\s+(?:on|in|over|for|from|since|of)?\s*(?:the\s+)?(?:(?:last|past)\s+\d{1,4}\s+(?:hours?|hrs?|h|days?|d|weeks?|w)|last\s+week|today|yesterday|this\s+(?:morning|week|evening|afternoon)|lately|recently|so\s+far|since\s+[a-z]+))?\s*[?.!]*\s*$`;
const LEAD = String.raw`^(?:(?:hey|hi|ok|okay|so|please|pls|can\s+you|could\s+you|would\s+you)\s+)*(?:(?:send|give|show|tell)\s+(?:me\s+)?)?(?:the\s+|a\s+|my\s+|quick\s+)*`;
const DIGEST_ASKS = [
  /\bdigest\b/i,
  new RegExp(LEAD + String.raw`(?:what(?:'s|\s+is|\s+has\s+been)\s+new|anything\s+new|any\s+(?:news|updates?)|what\s+happened|what\s+(?:did|have)\s+i\s+miss(?:ed)?|did\s+i\s+miss\s+anything|anything\s+i\s+missed|catch\s+me\s+up(?:\s+on)?|(?:morning\s+|evening\s+)?(?:summary|recap|briefing|update|rundown))` + WINDOW_TAIL, 'i'),
  // window only: "last 2 days", "send me last 2 days", "today's messages", "give me this week"
  new RegExp(LEAD + String.raw`(?:(?:last|past)\s+\d{1,4}\s+(?:hours?|hrs?|h|days?|d|weeks?|w)|last\s+week|today|yesterday|this\s+(?:morning|week))(?:'s)?(?:\s+(?:messages|chats|updates|activity))?\s*[?.!]*\s*$`, 'i'),
];
export const wantsDigest = (text: string): boolean => {
  const t = text.trim().replace(/[’]/g, "'").replace(/\s+/g, ' ');
  return DIGEST_ASKS.some((re) => re.test(t));
};
const MAX_HOURS = 720;

/** When the last clarification was asked, per database (for "second clarification in a row"). */
const lastAsked = new WeakMap<Db, number>();

interface Turn {
  deps: ConversationDeps;
  now: number;
  text: string;
  quotedId: string | null;
  quotedText: string | null;
  /** A clarification was pending when this message arrived. */
  wasPending: boolean;
  /** Set when this turn's reply is a clarifying question. */
  clarified?: boolean;
}

/** Words that name an action or a label, not which item is meant ("I replied to Kumar" is about Kumar). */
const ACTION_WORDS = new Set([
  'done', 'handled', 'sorted', 'replied', 'reply', 'closed', 'finished', 'complete', 'completed',
  'lead', 'leads', 'request', 'requests', 'urgent', 'spam', 'ignore', 'genuine', 'not', 'important',
  'mark', 'marked', 'item', 'one',
]);

const plainLine = (line: string): string =>
  line.replace(/^\s*\d+\.\s*/, '').replace(/_\([^)]*\)_\s*$/u, '').replace(/[*_]/g, '').replace(/\s+/g, ' ').trim();

function clarify(
  turn: Turn, question: string, options: ClarifyOption[], extra?: string, opts: { maxOptions?: number; pick?: ItemPick } = {},
): string {
  const { db } = turn.deps;
  const prev = lastAsked.get(db);
  const again = turn.wasPending || (prev !== undefined && turn.now - prev <= CLARIFY_TTL_MS);
  lastAsked.set(db, turn.now);
  turn.clarified = true;
  const parts = [opts.pick
    ? askItemNumber(db, turn.now, question, opts.pick)
    : askClarification(db, turn.now, question, options, opts.maxOptions)];
  if (extra) parts.push(extra);
  if (again) parts.push('', HELP_TEXT);
  return parts.join('\n');
}

function commandAction(deps: ConversationDeps, type: 'confirm' | 'cancel' | 'undo' | 'list_groups' | 'show_learned', now: number): Promise<string> {
  return executeCommand(deps, { type } as Command, now);
}

function fallbackOptions(text: string): ClarifyOption[] {
  return [
    { label: 'ask a question about your chats', action: { t: 'question', text } },
    { label: 'give feedback / teach me', action: { t: 'feedback', text } },
    { label: 'change a setting', action: { t: 'setting', text } },
  ];
}

/** Turns one of the understand step's guesses into an action, or null when it can't be acted on. */
function actionForGuess(guess: string, text: string, turn: Turn): OwnerAction | null {
  const profile = turn.deps.getProfile();
  const sc = matchShortcut(guess, { now: turn.now, timezone: profile.timezone, clarificationPending: false, confirmPending: true });
  if (sc?.t === 'persona') return { t: 'persona', text };
  if (sc && sc.t !== 'choose' && sc.t !== 'ack') return sc;
  const g = guess.toLowerCase();
  if (/\bhelp\b/.test(g)) return { t: 'help' };
  if (/\b(?:digest|summary)\b/.test(g) && !/\b(?:time|times|length|shorter|longer|setting)\b/.test(g)) {
    const m = /\b(\d{1,3})\s*(hours?|days?|weeks?)\b/.exec(g);
    if (!m) return { t: 'digest' };
    const n = Number(m[1]);
    const h = n * (m[2]!.startsWith('h') ? 1 : m[2]!.startsWith('d') ? 24 : 168);
    return { t: 'digest', sinceHours: Math.min(MAX_HOURS, Math.max(MIN_HOURS, h)) };
  }
  if (/\b(?:setting|time|times|length|shorter|longer|mute|pause|resume|schedule)\b/.test(g)) return { t: 'setting', text };
  if (/\b(?:feedback|teach|learn|rule|remember|prefer)\w*/.test(g)) return { t: 'feedback', text };
  if (/\b(?:about you|persona|myself|who i am)\b/.test(g)) return { t: 'persona', text };
  if (/\b(?:question|ask|find|search|what|who|when)\b/.test(g)) return { t: 'question', text };
  return null;
}

function unclear(turn: Turn, u: Understanding): string {
  const options: ClarifyOption[] = [];
  const seen = new Set<string>();
  for (const guess of u.alternatives) {
    const action = actionForGuess(guess, turn.text, turn);
    if (!action) continue;
    const key = JSON.stringify(action);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ label: guess, action });
  }
  return clarify(turn, 'I\'m not sure what you mean. Did you want to:', options.length ? options : fallbackOptions(turn.text), HELP_LINE);
}

function refById(turn: Turn, digestId: number): DigestRef | null {
  const d = getDigest(turn.deps.db, digestId);
  if (!d) return refFor(turn);
  return { digestId: d.id, sentAt: d.sentAt, entries: digestEntries(turn.deps.db, d.id), quoted: false };
}

function refFor(turn: Turn): DigestRef | null {
  return currentDigestRef(turn.deps.db, turn.quotedId);
}

/** The single digest entry a swipe-reply quotes, if the quoted text is exactly one entry. */
function quotedEntry(ref: DigestRef, quotedText: string | null): number | null {
  if (!ref.quoted || !quotedText) return null;
  const q = plainLine(quotedText);
  if (!q) return null;
  const hits = ref.entries.filter((e) => {
    const l = plainLine(e.line);
    return l && (q.includes(l) || l.includes(q));
  });
  return hits.length === 1 ? hits[0]!.n : null;
}

function ask(turn: Turn, text: string): Promise<string> {
  const { deps } = turn;
  return answerQuestion({ db: deps.db, llm: deps.llm, profile: deps.getProfile(), now: deps.now }, text,
    turn.quotedText ? { context: turn.quotedText } : {});
}

async function itemAction(turn: Turn, ref: DigestRef | null, numbers: number[], verb: ItemVerb): Promise<string> {
  if (!ref) return NO_DIGEST_REPLY;
  // Numbers against a digest from before numbering: say so rather than guess. (A description of an item
  // is answered as a question instead, in itemsByUnderstanding.)
  if (ref.entries.length === 0) return NO_NUMBERS_REPLY;
  return executeItemAction({ ...turn.deps, now: turn.now }, ref, numbers, verb);
}

async function settingAction(turn: Turn, text: string): Promise<string> {
  const { deps } = turn;
  const cmd = await parseCommand(deps.llm, text, turn.quotedText ?? deps.lastDigestText());
  if (cmd.type === 'not_a_command') {
    return clarify(turn, 'I couldn\'t tell which setting to change. Did you want to:', [
      { label: 'change when digests arrive or how long they are', action: { t: 'setting', text: `change my digest settings: ${text}` } },
      { label: 'teach me a preference', action: { t: 'feedback', text } },
      { label: 'ask a question about your chats', action: { t: 'question', text } },
    ], HELP_LINE);
  }
  return executeCommand(deps, cmd, turn.now);
}

async function feedbackAction(turn: Turn, text: string): Promise<string> {
  const reply = await learnFeedback({ ...turn.deps, now: turn.now }, text);
  if (reply !== null) return reply;
  return clarify(turn, 'I couldn\'t tell what to learn from that. Did you want to:', [
    { label: 'change a setting', action: { t: 'setting', text } },
    { label: 'ask a question about your chats', action: { t: 'question', text } },
  ], HELP_LINE);
}

async function questionAction(turn: Turn, text: string): Promise<string> {
  const { deps } = turn;
  const ref = turn.quotedId ? refFor(turn) : null;
  const n = ref ? quotedEntry(ref, turn.quotedText) : null;
  if (ref && n !== null) return itemAction(turn, ref, [n], { kind: 'question', text });
  return ask(turn, text);
}

async function runAction(turn: Turn, action: OwnerAction): Promise<string> {
  const { deps } = turn;
  switch (action.t) {
    case 'digest':
      await deps.runDigestNow(action.sinceHours !== undefined ? { sinceHours: action.sinceHours } : {});
      return ''; // the digest itself is the reply
    case 'items': {
      // Numbers from a clarification belong to the digest its options were built from.
      const ref = action.digestId !== undefined ? refById(turn, action.digestId) : refFor(turn);
      return itemAction(turn, ref, action.numbers, action.verb);
    }
    case 'question': return questionAction(turn, action.text);
    case 'feedback': return feedbackAction(turn, action.text);
    case 'setting': return settingAction(turn, action.text);
    case 'persona':
      if (!action.text.trim()) return PERSONA_PROMPT;
      return deps.mergePersona ? deps.mergePersona(action.text) : feedbackAction(turn, action.text);
    case 'help': return HELP_TEXT;
    case 'ack': return ''; // "thanks", "👍": nothing to send
    case 'command': return executeCommand(deps, action.cmd, turn.now);
    case 'confirm': case 'cancel': case 'undo': case 'list_groups': case 'show_learned':
      return commandAction(deps, action.t, turn.now);
  }
}

function verbFrom(u: Understanding, text: string): ItemVerb {
  if (u.verb === 'done') return { kind: 'done' };
  if (u.verb === 'question') return { kind: 'question', text };
  if (u.verb === 'label' && u.label) return { kind: 'label', label: u.label };
  return { kind: 'show' };
}

/** The message minus action and label words, so only words naming the item are matched. */
function descriptiveText(text: string, label: string | undefined): string {
  const drop = new Set([...ACTION_WORDS, ...contentWords(label ?? '')]);
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !drop.has(w)).join(' ');
}

/** The item numbers a message names itself: digits ("2", "#2", "2nd") and ordinal words ("the second one"). */
function namedNumbers(text: string): Set<number> {
  const t = text.toLowerCase();
  // Standalone numbers only ("2", "#2", "2nd"), not amounts of time or percentages ("2 days ago", "5pm", "10%").
  const ITEM_NUMBER = /(?<![\p{L}\p{N}.:])#?(\d{1,3})(?:st|nd|rd|th)?(?![\p{L}\p{N}%]|[.:]\d|\s*(?:days?|hours?|hrs?|weeks?|mins?|minutes?|am|pm|%)(?![\p{L}]))/gu;
  const out = new Set([...t.matchAll(ITEM_NUMBER)].map((m) => Number(m[1])));
  for (const w of t.match(/\p{L}+/gu) ?? []) if (ORDINAL_WORDS[w]) out.add(ORDINAL_WORDS[w]!);
  return out;
}

async function itemsByUnderstanding(turn: Turn, ref: DigestRef | null, u: Understanding): Promise<string> {
  if (!ref) return NO_DIGEST_REPLY;
  const verb = verbFrom(u, turn.text);
  // The model's item numbers count only when the message names them; for a description ("the Priya
  // one") a small model guesses a number, so the description is matched against the digest instead.
  const named = namedNumbers(turn.text);
  const numbers = u.items.filter((n) => named.has(n));
  if (numbers.length) return itemAction(turn, ref, numbers, verb);
  const quoted = quotedEntry(ref, turn.quotedText);
  if (quoted !== null) return itemAction(turn, ref, [quoted], verb);
  if (ref.entries.length === 0) return ask(turn, turn.text);
  const matches = matchEntriesByText(ref, descriptiveText(turn.text, u.label));
  if (matches.length === 1) return itemAction(turn, ref, [matches[0]!.n], verb);
  if (matches.length === 0) return clarify(turn, WHICH_NUMBER, [], undefined, { pick: { verb, digestId: ref.digestId } });
  return clarify(turn, 'Which one do you mean?', matches.map((e) => ({
    label: plainLine(e.line),
    action: { t: 'items', numbers: [e.n], verb, digestId: ref.digestId },
  })), undefined, { maxOptions: MAX_MATCH_OPTIONS });
}

async function dispatch(turn: Turn): Promise<string> {
  const { deps } = turn;
  const ref = refFor(turn);
  const u = await understand(deps.llm, deps.getProfile(), turn.text, { ref, quotedText: turn.quotedText, now: turn.now });
  switch (u.kind) {
    case 'items': return itemsByUnderstanding(turn, ref, u);
    case 'digest': {
      // The small model reads "in the last 2 days" as a digest request; only run one when asked for.
      if (!wantsDigest(turn.text)) return runAction(turn, { t: 'question', text: turn.text });
      const h = u.sinceHours === undefined ? undefined : Math.min(MAX_HOURS, Math.max(MIN_HOURS, Math.round(u.sinceHours)));
      return runAction(turn, h === undefined ? { t: 'digest' } : { t: 'digest', sinceHours: h });
    }
    case 'help': return HELP_TEXT;
    case 'question': return runAction(turn, { t: 'question', text: turn.text });
    case 'feedback': return runAction(turn, { t: 'feedback', text: turn.text });
    case 'setting': return runAction(turn, { t: 'setting', text: turn.text });
    case 'persona': return runAction(turn, { t: 'persona', text: turn.text });
    case 'unclear': return unclear(turn, u);
  }
}

/** Handles one owner message and returns the reply ('' when the action already sent its own output). */
export async function handleOwnerMessage(deps: ConversationDeps, m: NormalizedMessage): Promise<string> {
  const now = deps.now();
  const text = (m.text ?? m.mediaCaption ?? '').trim();
  if (!text) return '';
  const pending = pendingClarification(deps.db, now);
  // Quoted text is used only when it quotes one of our own messages (a digest, an answer).
  const quotedText = m.quotedId && isSentByAgent(deps.db, m.quotedId) ? m.quotedText ?? null : null;
  const turn: Turn = { deps, now, text, quotedId: m.quotedId, quotedText, wasPending: pending !== null };
  const reply = await respond(turn, pending);
  // "Second clarification in a row" only counts clarifications with nothing else in between.
  if (!turn.clarified) lastAsked.delete(deps.db);
  return reply;
}

/** A yes/no confirmation (not a clarification) is waiting and still fresh. */
function confirmPending(deps: ConversationDeps, now: number): boolean {
  const row = latestPendingAction<{ kind?: string }>(deps.db);
  return !!row && row.payload.kind !== 'clarify' && now - row.createdAt <= PENDING_TTL_MS;
}

async function respond(turn: Turn, pending: Clarification | null): Promise<string> {
  const { deps, now, text } = turn;
  const sc = matchShortcut(text, {
    now, timezone: deps.getProfile().timezone, clarificationPending: pending !== null, confirmPending: confirmPending(deps, now),
  });

  // 1. An answer to the pending clarification — unless the message is clearly a new request.
  if (pending && sc && INTERRUPTS.has(sc.t)) {
    clearPendingActions(deps.db);
    turn.wasPending = false;
  } else if (pending) {
    let chosen: OwnerAction | null = null;
    const picked = pending.pick ? (sc?.t === 'choose' ? sc.option : pickedNumber(text)) : null;
    if (pending.pick && picked !== null) {
      chosen = { t: 'items', numbers: [picked], verb: pending.pick.verb, digestId: pending.pick.digestId };
    } else if (pending.pick && (sc?.t === 'confirm' || sc?.t === 'choose')) {
      return 'Which number is it? Reply with the item\'s number from the digest.';
    } else if (sc?.t === 'choose') {
      chosen = pending.options[sc.option - 1]?.action ?? null;
      if (!chosen) {
        const n = pending.options.length;
        return n === 1
          ? 'There was only one option — reply "1" for it, or just say it another way.'
          : `I only gave ${n} options — reply with a number from 1 to ${n}, or just say it another way.`;
      }
    } else if (sc?.t === 'confirm' && pending.options.length === 1) {
      chosen = pending.options[0]!.action;
    } else if (sc?.t === 'confirm') {
      return 'Which one? Reply with the number of the option you want.';
    } else if (!pending.pick) {
      chosen = resolveChoice(pending, text);
    }
    if (chosen) {
      clearPendingActions(deps.db);
      turn.wasPending = false; // the clarification was answered
      return runAction(turn, chosen);
    }
  }

  // 2. Shortcuts: no LLM call.
  if (sc && sc.t !== 'choose') return runAction(turn, sc);

  // 2b. Missed-call questions are answered from the stored call records (no LLM call).
  const profile = deps.getProfile();
  const calls = detectCallQuestion(text, { now, timezone: profile.timezone });
  if (calls) return missedCallsReply(deps.db, profile, now, calls);

  // 3–4. Understand, then dispatch.
  return dispatch(turn);
}
