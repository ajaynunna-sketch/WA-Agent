import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { ItemKind, LlmClient, NormalizedMessage } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { labelFor } from '../profile/profile.js';
import { getChat, getMessage, listChats, listItems } from '../db/repo.js';
import { searchMessages } from '../search/search.js';
import { NOT_FOUND_ANSWER, buildAnswerPrompt, buildAskIntentPrompt, type AskSource } from '../llm/prompts.js';

const MAX_SOURCES = 12;
const DAY_MS = 86_400_000;
const digitsOf = (s: string): string => s.replace(/\D/g, '');
const jidDigits = (jid: string): string => digitsOf(jid.split('@')[0]!.split(':')[0]!);

const Intent = z.object({
  intent: z.enum(['open_items', 'search']),
  client: z.string().nullable(),
  sinceDays: z.number().nullable(),
  kinds: z.array(z.enum(['request', 'lead', 'expected_reply'])),
});

export function formatWhen(ts: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts));
  const g = (t: string): string => parts.find((p) => p.type === t)!.value;
  return `${g('day')} ${g('month')}, ${g('hour')}:${g('minute')}`;
}

/** `<chat name> · <d MMM, HH:mm>` plus a wa.me link for individual chats only. */
export function chatPointer(chat: { id: string; type: 'individual' | 'group'; name: string | null }, ts: number, timezone: string): string {
  const p = pointerParts(chat, ts, timezone);
  return [p.name, p.when, p.link].filter(Boolean).join(' · ');
}

function pointerParts(chat: { id: string; type: 'individual' | 'group'; name: string | null }, ts: number, timezone: string) {
  const d = jidDigits(chat.id);
  return {
    name: chat.name ?? (d || chat.id),
    when: formatWhen(ts, timezone),
    link: chat.type === 'individual' && d ? `https://wa.me/${d}` : '',
  };
}

export function chatIdsForClient(db: Db, profile: Profile, clientName: string): string[] {
  const q = clientName.trim().toLowerCase();
  if (!q) return [];
  const ids = new Set<string>();
  const matches = (s: string): boolean => {
    const l = s.trim().toLowerCase();
    return l !== '' && (l.includes(q) || q.includes(l));
  };
  const tokens = (x: string): string[] => x.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  const qTokens = tokens(q);
  const personMatches = (name: string): boolean => matches(name) || tokens(name).some((t) => qTokens.includes(t));
  for (const g of profile.trackedGroups) if (matches(g.client)) ids.add(g.jid);
  for (const p of profile.people) {
    if (!personMatches(p.name)) continue;
    const d = digitsOf(p.phone);
    if (!d) continue;
    if (d.length === 10) {
      for (const c of listChats(db)) if (c.type === 'individual' && jidDigits(c.id).endsWith(d)) ids.add(c.id);
    } else {
      ids.add(`${d}@s.whatsapp.net`);
    }
  }
  return [...ids];
}

function senderOf(m: NormalizedMessage, profile: Profile): string {
  return labelFor(profile, m.senderJid)?.name ?? m.senderName ?? (m.fromMe ? 'You' : jidDigits(m.senderJid) || m.senderJid);
}

export async function answerQuestion(
  deps: { db: Db; llm: LlmClient; profile: Profile; now?: () => number },
  question: string,
): Promise<string> {
  const { db, llm, profile } = deps;
  const now = (deps.now ?? Date.now)();
  const ip = buildAskIntentPrompt(profile, question);
  const intent = await llm.json({ ...ip, schema: Intent, priority: 'ask', size: 'small' });

  const client = intent.client?.trim() || null;
  const scope = client ? chatIdsForClient(db, profile, client) : undefined;
  const since = intent.sinceDays ? now - intent.sinceDays * DAY_MS : undefined;

  const gathered = new Map<string, { m: NormalizedMessage; note?: string }>();
  if (!(scope && scope.length === 0)) {
    if (intent.intent === 'open_items') {
      const kinds: (ItemKind | undefined)[] = intent.kinds.length ? intent.kinds : [undefined];
      for (const kind of kinds) {
        for (const it of listItems(db, { status: 'open', chatIds: scope, kind, since })) {
          const m = getMessage(db, it.sourceMessageId);
          if (m && !gathered.has(m.id)) gathered.set(m.id, { m, note: `${it.kind}: ${it.summary}` });
        }
      }
    } else {
      for (const m of await searchMessages(db, llm, { text: question, chatIds: scope, since, k: MAX_SOURCES })) {
        if (!gathered.has(m.id)) gathered.set(m.id, { m });
      }
    }
  }
  const picked = [...gathered.values()].slice(0, MAX_SOURCES);
  if (picked.length === 0) return NOT_FOUND_ANSWER;

  const lines = picked.map(({ m }, i) => {
    const chat = { id: m.chatId, type: m.chatType, name: m.chatName ?? getChat(db, m.chatId)?.name ?? null };
    const { name, when, link } = pointerParts(chat, m.ts, profile.timezone);
    const media = m.mediaType && !m.text && !m.mediaCaption ? ` · sent a ${m.mediaType} — open chat` : '';
    return { n: i + 1, name, when, link, sender: senderOf(m, profile), media, body: m.text ?? m.mediaCaption ?? '' };
  });
  const srcs: AskSource[] = lines.map((l, i) => ({
    n: l.n,
    line: JSON.stringify({ chat: l.name, sender: l.sender, time: l.when, text: l.body || undefined, media: picked[i]!.m.mediaType ?? undefined }),
    note: picked[i]!.note,
  }));
  const ap = buildAnswerPrompt(profile, question, srcs);
  const answer = (await llm.text({ ...ap, priority: 'ask', size: 'large' })).trim();
  const block = lines.map((l) => `[${l.n}] ${l.name} · ${l.sender} · ${l.when}${l.link ? ` · ${l.link}` : ''}${l.media}`);
  return `${answer}\n\nSources:\n${block.join('\n')}`;
}
