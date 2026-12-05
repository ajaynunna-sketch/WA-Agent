// The conversation layer: turns any owner message in the self-chat into one action.
// Order: pending clarification → shortcut (no LLM) → missed-call questions → plain "Ravi is my designer" naming
// saved contacts → intent match (local embeddings) → understand (one small LLM call) → dispatch.
import type { Db } from '../db/schema.js';
import { detectCallQuestion, missedCallsReply } from './calls.js';
import type { NormalizedMessage } from '../types.js';
import { clearPendingActions, digestEntries, getDigest, isSentByAgent, lastDigest, latestPendingAction } from '../db/repo.js';
import { answerQuestion } from '../ask/answer.js';
import { PENDING_TTL_MS, executeCommand, parseCommand, type Command, type CommandDeps } from '../commands/commands.js';
import { matchShortcut, type ItemVerb, type Shortcut } from './shortcuts.js';
import { currentDigestRef, descriptiveText, matchEntriesByText, type DigestRef } from './references.js';
import {
  CLARIFY_TTL_MS, askClarification, askIntentCheck, askItemNumber, pendingClarification, pickedNumber, resolveChoice,
  type Clarification, type ClarifyOption, type IntentCheck, type ItemPick,
} from './clarify.js';
import { executeItemAction } from './item-actions.js';
import { understand, type Understanding } from './understand.js';
import { learnFeedback } from './feedback.js';
import { HELP_TEXT } from './help.js';
import type { OwnerAction } from './types.js';
import type { IntentMatch, IntentMatcher } from './intents.js';
import { INTENT_BANK, type IntentId } from './intent-bank.js';
import { andList, namedNumbers, newDigestTimes, paramSummary, parseDigestTimes, toAction } from './intent-params.js';
import { assignPeople, parseAssignment, tagContact, type Assignment } from '../contacts/assign.js';
import { rankContacts } from '../contacts/match.js';
import { WHO_SKIPPED, applyWhoAnswer, freshPeopleList, isSkip, showWhosWho } from '../contacts/whos-who.js';

export type { OwnerAction } from './types.js';

export type ConversationDeps = CommandDeps & {
  now: () => number;
  /** Text of the last digest (or agent message) sent, the context for parsing a setting. */
  lastDigestText: () => string | null;
  /** Merges a self-description into the profile (persona). Without it, persona text is learned as feedback. */
  mergePersona?: (text: string) => Promise<string>;
  /** Meaning-based matcher for any wording; without it, unmatched messages go straight to understand. */
  intents?: IntentMatcher;
};

export const NO_DIGEST_REPLY = 'I haven\'t sent you a digest yet — say "digest" to get one.';
export const NO_NUMBERS_REPLY = 'That digest doesn\'t have numbered items — say "digest" for a fresh one.';
export const WHICH_NUMBER = 'I couldn\'t tell which item you mean. Which number is it in the digest?';
export const CHECK_DECLINED_REPLY = 'OK — what would you like me to do?';
export const PERSONA_PROMPT = 'Go ahead — send it in one message, like "here\'s more about me: I run a bakery and most orders come on WhatsApp".';
/** More description matches than this are still listed, up to this many. */
const MAX_MATCH_OPTIONS = 6;
/** Shortcuts that are clearly a new request: while a clarification is pending they run and replace it. */
const INTERRUPTS: ReadonlySet<Shortcut['t']> = new Set(['items', 'digest', 'ack', 'command', 'persona', 'whos_who']);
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
/** The words of an intent check the owner said "no" to: learned under the intent of their next message. */
const declined = new WeakMap<Db, { text: string; at: number }>();
const DESCRIBE = new Map<IntentId, string>(INTENT_BANK.map((b) => [b.id, b.describe]));
/** Intents never asked about with "I think you want to …": a question is answered, yes/no fall through. */
const NO_CHECK: ReadonlySet<IntentId> = new Set(['question', 'confirm', 'cancel']);
/**
 * Never learned from a correction: free-text intents (any wording fits them), and quick look-ups the owner
 * often sends right after a "no" just to look around (help, list my groups, what have you learned, undo).
 */
const NEVER_LEARN: ReadonlySet<IntentId> = new Set(['question', 'about_me', 'teach_rule', 'help', 'list_groups', 'show_learned', 'undo', 'whos_who']);
/** Words that turn a yes into something else ("haan but rule 3", "ok not now"). */
const YES_BUT = /\b(?:but|not|par|lekin|magar|kaani|aana|ana)\b/i;
/** A loosely-worded yes is taken as yes to a pending destructive action only when it is short and plain. */
const plainYes = (text: string): boolean => {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length <= 3 && !/\d/.test(text) && !YES_BUT.test(text);
};
/** A message shaped like a question: a "?" or a question word first. */
const QUESTION_START = /^\s*(?:what|what's|whats|who|whom|whose|when|where|why|how|which|did|does|do|is|are|was|were|has|have|had|can|could|will|would|should)\b/i;
const looksLikeQuestion = (text: string): boolean => text.includes('?') || QUESTION_START.test(text);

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
  /** Words of an intent check declined by the previous message (within 10 minutes), to learn under this one's intent. */
  declined: string | null;
}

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

async function itemAction(turn: Turn, ref: DigestRef | null, numbers: number[], verb: ItemVerb, confirm = false): Promise<string> {
  if (!ref) return NO_DIGEST_REPLY;
  // Numbers against a digest from before numbering: say so rather than guess. (A description of an item
  // is answered as a question instead, in itemsByUnderstanding.)
  if (ref.entries.length === 0) return NO_NUMBERS_REPLY;
  return executeItemAction({ ...turn.deps, now: turn.now }, ref, numbers, verb, { confirm });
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
  if (cmd.type === 'set_digest' && cmd.times?.length && cmd.times.every((t) => /^\d{2}:\d{2}$/.test(t))) {
    // Same rules as the intent path: moving one digest keeps the others, and a shorter schedule is checked first.
    const current = deps.getProfile().digest.times;
    const times = newDigestTimes(text, cmd.times, current);
    const next: Command = { ...cmd, times };
    if (times.length < current.length) {
      const describe = `${DESCRIBE.get('digest_times') ?? 'change what time your digests come'} (only ${andList(times)}, instead of ${andList(current)})`;
      return askIntentCheck(deps.db, turn.now, describe, { t: 'command', cmd: next }, { intent: 'digest_times', text });
    }
    return executeCommand(deps, next, turn.now);
  }
  return runCommand(turn, cmd, text);
}

/**
 * A tag with no phone number names people: they are resolved against the saved contacts (in src/contacts, which
 * commands.ts can't import). The owner's own words are read first; the model's name, kept whole, is the fallback.
 */
function runCommand(turn: Turn, cmd: Command, text: string): Promise<string> {
  const { deps } = turn;
  if (cmd.type !== 'tag' || /\d/.test(cmd.phone)) return executeCommand(deps, cmd, turn.now);
  const parsed = parseAssignment(text);
  const role = cmd.role?.trim();
  const name = cmd.name.trim();
  const people = parsed?.people ?? (name ? [role ? { name, role } : { name }] : []);
  return Promise.resolve(assignPeople({ ...deps, now: turn.now }, { people, label: parsed ? parsed.label : cmd.label }));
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
      return itemAction(turn, ref, action.numbers, action.verb, action.confirm === true);
    }
    case 'question': return questionAction(turn, action.text);
    case 'feedback': return feedbackAction(turn, action.text);
    case 'setting': return settingAction(turn, action.text);
    case 'persona':
      if (!action.text.trim()) return PERSONA_PROMPT;
      return deps.mergePersona ? deps.mergePersona(action.text) : feedbackAction(turn, action.text);
    case 'help': return HELP_TEXT;
    case 'calls': return missedCallsReply(deps.db, deps.getProfile(), turn.now, action);
    case 'ack': return ''; // "thanks", "👍": nothing to send
    case 'command': return runCommand(turn, action.cmd, turn.text);
    case 'assign': return assignPeople({ ...deps, now: turn.now }, action);
    case 'tag_contact': return tagContact({ ...deps, now: turn.now }, action);
    case 'whos_who': return showWhosWho({ ...deps, now: turn.now });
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
  // A declined check is learned from the very next message only.
  const memo = declined.get(deps.db);
  declined.delete(deps.db);
  const turn: Turn = {
    deps, now, text, quotedId: m.quotedId, quotedText, wasPending: pending !== null,
    declined: memo && now - memo.at <= CLARIFY_TTL_MS ? memo.text : null,
  };
  const reply = await respond(turn, pending);
  // "Second clarification in a row" only counts clarifications with nothing else in between.
  if (!turn.clarified) lastAsked.delete(deps.db);
  return reply;
}

/** A yes/no confirmation (not a clarification) is waiting and still fresh. */
function confirmPending(deps: ConversationDeps, now: number): boolean {
  const row = latestPendingAction<{ kind?: string }>(deps.db);
  // Clarifications and the who's who list have a kind; a stashed confirmation has none.
  return !!row && row.payload.kind === undefined && now - row.createdAt <= PENDING_TTL_MS;
}

/** The intent a shortcut carries out, for learning a declined check's words under it (none for yes/no/thanks). */
function shortcutIntent(sc: Shortcut): IntentId | null {
  switch (sc.t) {
    case 'digest': return 'digest_now';
    case 'help': case 'undo': case 'list_groups': case 'show_learned': case 'whos_who': return sc.t;
    case 'persona': return 'about_me';
    case 'items': return sc.verb.kind === 'done' ? 'items_done' : sc.verb.kind === 'label' ? 'items_label' : sc.verb.kind === 'show' ? 'items_show' : null;
    case 'command': {
      const c = sc.cmd.type;
      return c === 'forget_rule' || c === 'forget_example' || c === 'untrack_group' || c === 'track_group' || c === 'mute'
        || c === 'unmute' || c === 'pause' || c === 'resume' || c === 'end_trial' || c === 'tag' ? c : null;
    }
    default: return null;
  }
}

/** The owner said what they meant after declining a check: their first words are an example of this intent. */
async function learnDeclined(turn: Turn, intent: IntentId | null): Promise<void> {
  const words = turn.declined;
  if (!intent || !words || !turn.deps.intents) return;
  turn.declined = null;
  if (NEVER_LEARN.has(intent)) return;
  await turn.deps.intents.learn(intent, words);
}

function declineCheck(turn: Turn, check: IntentCheck): string {
  clearPendingActions(turn.deps.db);
  turn.wasPending = false;
  declined.set(turn.deps.db, { text: check.text, at: turn.now });
  return CHECK_DECLINED_REPLY;
}

/** Acts on a confident intent match, or asks "I think you want to … — is that right?"; null to fall through. */
async function intentAction(turn: Turn, m: IntentMatch | null): Promise<string | null> {
  const { deps } = turn;
  if (!m || m.decision === 'none') return null;
  if (m.decision === 'check' && NO_CHECK.has(m.intent)) return null;
  // A destructive action waiting for a yes takes only a plain yes: "haan but rule 3 not 2" is not one.
  if (m.intent === 'confirm' && !plainYes(turn.text)) {
    const row = latestPendingAction<{ kind?: string; description?: string }>(deps.db);
    if (row && row.payload.kind !== 'clarify' && row.payload.description && turn.now - row.createdAt <= PENDING_TTL_MS) {
      return `Reply yes to ${row.payload.description}, or no.`;
    }
  }
  // The model often reads a question with a time window as a digest request: answer it as asked.
  if (m.intent === 'digest_now' && !wantsDigest(turn.text) && looksLikeQuestion(turn.text)) {
    return m.decision === 'act' ? runAction(turn, { t: 'question', text: turn.text }) : null;
  }
  const profile = deps.getProfile();
  const current = profile.digest.times;
  const r = await toAction(m.intent, turn.text, { llm: deps.llm, now: turn.now, timezone: profile.timezone, digestTimes: current });
  if (r === null) return null;
  // A swipe-reply ("mute this") names its target in the quote: understand reads the quote, so ask nothing here.
  if ('needs' in r) return m.decision === 'act' && !turn.quotedText ? r.needs : null;
  // Hours read without am/pm ("at 9 and 7") are shown for a yes rather than set silently.
  const guessedTimes = m.intent === 'digest_times' && parseDigestTimes(turn.text).guessed;
  // A schedule with fewer digests than now ("only at 8pm") is shown for a yes too.
  const newTimes = r.t === 'command' && r.cmd.type === 'set_digest' ? r.cmd.times ?? null : null;
  const fewerTimes = !!newTimes && newTimes.length < current.length;
  if (m.decision === 'check' || guessedTimes || fewerTimes) {
    const describe = DESCRIBE.get(m.intent) ?? m.intent;
    // Stashed actions (forget, mute, untrack, done on several) show their details in their own confirmation.
    const params = fewerTimes ? `only ${andList(newTimes!)}, instead of ${andList(current)}`
      : r.t === 'items' && r.confirm ? null : paramSummary(r);
    return askIntentCheck(deps.db, turn.now, params ? `${describe} (${params})` : describe, r, { intent: m.intent, text: turn.text });
  }
  // Destructive commands (forget, mute, untrack, end trial, done on several items) stash a confirmation here.
  const reply = await runAction(turn, r);
  if (m.intent !== 'confirm' && m.intent !== 'cancel') await learnDeclined(turn, m.intent);
  return reply;
}

/**
 * The words read plainly as an assignment ("Ravi is my designer") whose every name has a contact matching by whole
 * words or exactly; null otherwise (then the usual intent → understand path decides).
 */
function plainAssignment(db: Db, text: string, now: number): Assignment | null {
  const a = parseAssignment(text);
  if (!a || a.people.length === 0) return null;
  const found = (name: string): boolean => rankContacts(db, name, now).some((x) => x.score >= 2 && (x.c.phone || x.c.lid));
  return a.people.every((p) => found(p.name)) ? a : null;
}

async function respond(turn: Turn, pending: Clarification | null, forced?: Shortcut): Promise<string> {
  const { deps, now, text } = turn;
  const sc = forced ?? matchShortcut(text, {
    now, timezone: deps.getProfile().timezone, clarificationPending: pending !== null, confirmPending: confirmPending(deps, now),
  });
  let open = pending;

  // 1. An answer to the pending clarification — unless the message is clearly a new request.
  if (pending && sc && INTERRUPTS.has(sc.t)) {
    clearPendingActions(deps.db);
    turn.wasPending = false;
    open = null;
  } else if (pending) {
    if (pending.check && sc?.t === 'cancel') return declineCheck(turn, pending.check);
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
      const reply = await runAction(turn, chosen);
      // A "yes" to "I think you want to …": these words now mean that intent.
      if (pending.check && deps.intents) await deps.intents.learn(pending.check.intent, pending.check.text);
      return reply;
    }
  }
  // 1b. An answer to the who's who list, when it is the last numbered list shown (numbers after a newer digest are
  // the digest's), unless the message swipe-replies to a digest.
  const people = open ? null : freshPeopleList(deps.db, now);
  if (people && people.createdAt > (lastDigest(deps.db)?.sentAt ?? 0) && !refFor(turn)?.quoted) {
    if (isSkip(text)) {
      clearPendingActions(deps.db);
      return WHO_SKIPPED;
    }
    const reply = applyWhoAnswer(deps, text, now);
    if (reply !== null) return reply;
  }

  /** A check not answered yes or no lapses once the message turns out to be something else. */
  const lapseCheck = (): void => {
    if (!open?.check) return;
    clearPendingActions(deps.db);
    turn.wasPending = false;
    open = null;
  };

  // 2. Shortcuts: no LLM call.
  if (sc && sc.t !== 'choose') {
    lapseCheck();
    const reply = await runAction(turn, sc);
    await learnDeclined(turn, shortcutIntent(sc));
    return reply;
  }

  // 3. Missed-call questions are answered from the stored call records (no LLM call).
  const profile = deps.getProfile();
  const calls = detectCallQuestion(text, { now, timezone: profile.timezone });
  if (calls) {
    lapseCheck();
    const reply = missedCallsReply(deps.db, profile, now, calls);
    await learnDeclined(turn, 'missed_calls');
    return reply;
  }

  // 3b. "Ravi is my designer" where every name matches a saved contact by whole words: tagged with no model call.
  const named = plainAssignment(deps.db, text, now);
  if (named) {
    lapseCheck();
    const reply = await runAction(turn, { t: 'assign', ...named });
    await learnDeclined(turn, 'tag');
    return reply;
  }

  // 4. Meaning-based intent match (local embeddings). A confident yes/no answers what is pending.
  const match = deps.intents ? await deps.intents.match(text) : null;
  if (open && match?.decision === 'act' && (match.intent === 'confirm' || match.intent === 'cancel')) {
    return respond(turn, open, { t: match.intent });
  }
  lapseCheck();
  const byIntent = await intentAction(turn, match);
  if (byIntent !== null) return byIntent;

  // 5. Understand, then dispatch.
  return dispatch(turn);
}
