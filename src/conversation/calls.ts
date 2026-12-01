import type { Db } from '../db/schema.js';
import { getChat, listCalls } from '../db/repo.js';
import { labelFor, type Profile } from '../profile/profile.js';
import { pointerParts } from '../ask/answer.js';
import { parseWindow } from './shortcuts.js';

/**
 * Questions about missed calls are answered straight from the stored call records — no LLM call,
 * so "any missed calls in the last 2 days?" is fast and never mistaken for a digest request.
 */
const CALL_QUESTION = /\b(missed\s+(?:voice\s+|video\s+|group\s+)?calls?|who\s+(?:has\s+|have\s+)?called|any\s*(?:one|body)?\s+call(?:ed|s)?)\b/i;
const WINDOW_PHRASE =
  /\b((?:in|over|for|during|from)\s+)?(?:the\s+)?((?:last|past)\s+\d{1,4}\s+(?:hours?|hrs?|h|days?|d|weeks?|w)|today|yesterday|this\s+morning|this\s+week|since\s+(?:last\s+)?(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)[a-z]*)\b/i;
const DEFAULT_HOURS = 7 * 24;

export interface CallQuestion { sinceHours: number; label: string }

export function detectCallQuestion(text: string, ctx: { now: number; timezone: string }): CallQuestion | null {
  if (!CALL_QUESTION.test(text)) return null;
  const w = WINDOW_PHRASE.exec(text);
  const phrase = w?.[2]?.toLowerCase().replace(/\s+/g, ' ');
  const hours = phrase ? parseWindow(phrase, { ...ctx, clarificationPending: false }) : null;
  if (hours === null || !phrase) return { sinceHours: DEFAULT_HOURS, label: 'the last 7 days' };
  const label = /^(last|past) /.test(phrase) ? `the ${phrase}` : phrase;
  return { sinceHours: hours, label };
}

function kindOf(text: string | null): string {
  return (text ?? '').replace(/^📞\s*Missed\s*/i, 'missed ').toLowerCase() || 'missed call';
}

export function missedCallsReply(db: Db, profile: Profile, now: number, q: CallQuestion): string {
  const calls = listCalls(db, now - q.sinceHours * 3_600_000, now);
  if (calls.length === 0) return `No missed calls in ${q.label}.`;
  const lines = calls.map((m) => {
    const c = getChat(db, m.chatId);
    const phoneJid = m.chatPhoneJid ?? c?.phone_jid ?? null;
    const { name, when, link } = pointerParts(
      { id: m.chatId, type: m.chatType, name: m.chatName ?? c?.name ?? null, phoneJid }, m.ts, profile.timezone,
    );
    const who = labelFor(profile, phoneJid ?? m.senderJid)?.name ?? m.senderName ?? name;
    return `• *${who}* — ${kindOf(m.text)} · ${when}${link ? ` · ${link}` : ''}`;
  });
  return [`📞 Missed calls in ${q.label} (${calls.length}):`, ...lines].join('\n');
}
