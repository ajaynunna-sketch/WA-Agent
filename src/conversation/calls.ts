import type { Db } from '../db/schema.js';
import { contactName, getChat, listCalls } from '../db/repo.js';
import { labelFor, type Profile } from '../profile/profile.js';
import { pointerParts } from '../ask/answer.js';
import type { NormalizedMessage } from '../types.js';
import { parseWindow } from './shortcuts.js';

/**
 * Questions about missed calls are answered straight from the stored call records — no LLM call,
 * so "any missed calls in the last 2 days?" is fast and never mistaken for a digest request.
 * The patterns are deliberately narrow: anything that isn't clearly a missed-call question
 * ("who called the meeting?", "did anyone call the plumber") goes to the normal understanding step.
 */
const WINDOW = String.raw`(?:(?:in|over|during|for|from)\s+)?(?:the\s+)?(?:(?:last|past)\s+\d{1,4}\s+(?:hours?|hrs?|h|days?|d|weeks?|w)|last\s+week|today|yesterday|this\s+morning|this\s+week|since\s+(?:last\s+)?(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)[a-z]*)`;
/** After the call words: nothing, punctuation, or a time window — and nothing else. */
const TAIL = String.raw`(?:,?\s+${WINDOW})?(?:,?\s+(?:please|pls|thanks|thank you|thx))?\s*[?.!]*\s*$`;
const CALL_QUESTIONS = [
  // "any missed calls (in the last 2 days)?", "missed calls since Monday", "were there any missed calls today"
  new RegExp(String.raw`^(?:(?:show|list|check)(?:\s+me)?(?:\s+(?:my|the))?\s+|(?:are|were|did|do)\s+(?:there|i|we)\s+(?:have\s+)?)?(?:any\s+)?(?:missed\s+(?:voice\s+|video\s+|group\s+)?calls?)${TAIL}`, 'i'),
  // "did I miss any calls (today)?"
  new RegExp(String.raw`^(?:did|have)\s+(?:i|we)\s+miss(?:ed)?\s+(?:any\s+)?calls?${TAIL}`, 'i'),
  // "who called (me)?", "who has called me today"
  new RegExp(String.raw`^who\s+(?:has\s+|have\s+)?called(?:\s+(?:me|us))?${TAIL}`, 'i'),
  // "did anyone call (me)?", "any calls this morning", "anybody called?"
  new RegExp(String.raw`^(?:did\s+|has\s+)?(?:any\s*one|any\s*body|any)\s+(?:calls?|called|call)(?:\s+(?:me|us))?${TAIL}`, 'i'),
];
const WINDOW_RE = new RegExp(WINDOW, 'i');
const DEFAULT_HOURS = 7 * 24;
const DEFAULT_LABEL = 'in the last 7 days';
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

export interface CallQuestion { sinceHours: number; label: string }

/** How the window reads after "No missed calls …" / "Missed calls … (n):". */
function windowLabel(phrase: string): string {
  if (/^(last|past) /.test(phrase)) return phrase === 'last week' ? 'in the last week' : `in the ${phrase}`;
  const since = /^since (?:last )?([a-z]+)$/.exec(phrase);
  if (since) {
    const day = WEEKDAY_NAMES.find((d) => d.startsWith(since[1]!.slice(0, 3))) ?? since[1]!;
    return `since ${day[0]!.toUpperCase()}${day.slice(1)}`;
  }
  return phrase; // today, yesterday, this morning, this week
}

export function detectCallQuestion(text: string, ctx: { now: number; timezone: string }): CallQuestion | null {
  const t = text.trim().replace(/\s+/g, ' ');
  if (!CALL_QUESTIONS.some((re) => re.test(t))) return null;
  return callWindow(t, ctx);
}

/** The time window a message names ("in the last 2 days", "today"), or the last 7 days when it names none. */
export function callWindow(text: string, ctx: { now: number; timezone: string }): CallQuestion {
  return namedWindow(text, ctx) ?? { sinceHours: DEFAULT_HOURS, label: DEFAULT_LABEL };
}

/** The time window a message names anywhere in it ("… in the last 2 days", "today"), or null. */
export function namedWindow(text: string, ctx: { now: number; timezone: string }): CallQuestion | null {
  const t = text.trim().replace(/\s+/g, ' ');
  const phrase = WINDOW_RE.exec(t)?.[0]
    ?.toLowerCase()
    .replace(/^(?:in|over|during|for|from)\s+/, '')
    .replace(/^the\s+/, '');
  if (!phrase) return null;
  const hours = parseWindow(phrase, { ...ctx, clarificationPending: false });
  return hours === null ? null : { sinceHours: hours, label: windowLabel(phrase) };
}

/** WhatsApp can report one missed call twice (live + history/offline); keep one per chat per minute. */
export function dedupeCalls(calls: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of [...calls].sort((a, b) => a.ts - b.ts)) {
    const dup = out.some((o) => o.chatId === m.chatId && o.text === m.text && Math.abs(m.ts - o.ts) <= 60_000);
    if (!dup) out.push(m);
  }
  return out;
}

export function callKind(text: string | null): string {
  return (text ?? '').replace(/^📞\s*Missed\s*/i, 'missed ').toLowerCase() || 'missed call';
}

/** A readable caller name: profile label, then chat/sender name; never a raw LID. */
export function callerName(name: string): string {
  return /@lid$/.test(name) || /^\d+@/.test(name) ? 'Unknown contact' : name;
}

export function missedCallsReply(db: Db, profile: Profile, now: number, q: CallQuestion): string {
  const calls = dedupeCalls(listCalls(db, now - q.sinceHours * 3_600_000, now));
  if (calls.length === 0) return `No missed calls ${q.label}.`;
  const lines = calls.map((m) => {
    const c = getChat(db, m.chatId);
    const phoneJid = m.chatPhoneJid ?? c?.phone_jid ?? null;
    const { name, when, link } = pointerParts(
      { id: m.chatId, type: m.chatType, name: m.chatName ?? c?.name ?? null, phoneJid }, m.ts, profile.timezone,
    );
    const label = phoneJid || !m.senderJid.endsWith('@lid') ? labelFor(profile, phoneJid ?? m.senderJid)?.name : undefined;
    const who = callerName(label ?? contactName(db, m.senderJid) ?? m.senderName ?? name);
    return `• *${who}* — ${callKind(m.text)} · ${when}${link ? ` · ${link}` : ''}`;
  });
  return [`📞 Missed calls ${q.label} (${calls.length}):`, ...lines].join('\n');
}
