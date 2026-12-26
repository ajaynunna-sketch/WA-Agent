import { LlmFormatError } from '../llm/client.js';
import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { ItemKind, LlmClient, NormalizedMessage } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { displayName, labelFor } from '../profile/profile.js';
import { chatPhoneJid, contactName, getChat, getMessage, listChats, listItems, messagesAfter, recentMessages } from '../db/repo.js';
import { searchMessages } from '../search/search.js';
import { buildAnswerPrompt, buildAskIntentPrompt, type AskSource } from '../llm/prompts.js';

const MAX_SOURCES = 12;
const DAY_MS = 86_400_000;
const digitsOf = (s: string): string => s.replace(/\D/g, '');
const jidDigits = (jid: string): string => digitsOf(jid.split('@')[0]!.split(':')[0]!);

// Small local models often return slightly-off JSON here (a missing field, "7" instead of 7,
// "requests" instead of "request"). Accept what is usable and default the rest.
const KIND_ALIASES: Record<string, ItemKind> = {
  request: 'request', requests: 'request', lead: 'lead', leads: 'lead',
  expected_reply: 'expected_reply', expected_replies: 'expected_reply', reply: 'expected_reply', replies: 'expected_reply',
};
const Intent = z.object({
  intent: z.enum(['open_items', 'search']).catch('search'),
  client: z.preprocess((v) => (typeof v === 'string' && v.trim() ? v : null), z.string().nullable()).catch(null),
  sinceDays: z.preprocess((v) => {
    const n = typeof v === 'string' ? Number(v) : v;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
  }, z.number().nullable()).catch(null),
  kinds: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
    .transform((ks) => [...new Set(ks.map((k) => KIND_ALIASES[String(k).toLowerCase()]).filter((k): k is ItemKind => !!k))])
    .catch([]),
});
const PLAIN_SEARCH = { intent: 'search' as const, client: null, sinceDays: null, kinds: [] as ItemKind[] };

export function formatWhen(ts: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ts));
  const g = (t: string): string => parts.find((p) => p.type === t)!.value;
  return `${g('day')} ${g('month')}, ${g('hour')}:${g('minute')}`;
}

export interface PointerChat { id: string; type: 'individual' | 'group'; name: string | null; phoneJid?: string | null }

/** `<chat name> · <d MMM, HH:mm>` plus a wa.me link for individual chats with a known phone number. */
export function chatPointer(chat: PointerChat, ts: number, timezone: string): string {
  const p = pointerParts(chat, ts, timezone);
  return [p.name, p.when, p.link].filter(Boolean).join(' · ');
}

export function pointerParts(chat: PointerChat, ts: number, timezone: string) {
  // A LID is not a phone number: never build a wa.me link (or a "number" name) from it.
  const phone = chat.phoneJid ?? (chat.id.endsWith('@lid') ? null : chat.id);
  const d = phone ? jidDigits(phone) : '';
  return {
    name: chat.name ?? (d ? `+${d}` : chat.type === 'group' ? 'Unnamed group' : 'Unknown contact'),
    when: formatWhen(ts, timezone),
    link: chat.type === 'individual' && d ? `https://wa.me/${d}` : '',
  };
}

const GENERIC = new Set(['traders', 'trading', 'enterprises', 'enterprise', 'solutions', 'services', 'agency', 'pvt', 'ltd', 'private', 'limited', 'company', 'co', 'group', 'india', 'the']);
const words = (x: string): string[] => x.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function nameMatcher(q: string): { exact: (c: string) => boolean; loose: (c: string) => boolean } {
  const ql = q.trim().toLowerCase();
  const need = words(q).filter((t) => t.length >= 3 && !GENERIC.has(t));
  return {
    exact: (c) => c.trim().toLowerCase() === ql,
    loose: (c) => { const cw = words(c); return need.length > 0 && need.every((t) => cw.includes(t)); },
  };
}

interface Entity { name: string; ids: Set<string> }

function personIds(db: Db, phone: string, lid?: string): string[] {
  const lidIds = lid ? [lid] : [];
  const d = digitsOf(phone);
  if (!d) return lidIds;
  // Chats keyed by LID match through their stored phone JID.
  const matches = (pd: string): boolean => (d.length === 10 ? pd.endsWith(d) : pd === d);
  const chats = listChats(db).filter((c) => c.type === 'individual')
    .filter((c) => matches(jidDigits(chatPhoneJid(c, c.id) ?? '')))
    .map((c) => c.id);
  return [...new Set([...(d.length === 10 ? [] : [`${d}@s.whatsapp.net`]), ...chats, ...lidIds])];
}

export type ClientResolution = { ids: string[] } | { ambiguous: string[]; ids: string[] };

export function resolveClient(db: Db, profile: Profile, clientName: string): ClientResolution {
  if (!clientName.trim()) return { ids: [] };
  const m = nameMatcher(clientName);
  const entities = (cands: { name: string; ids: string[] }[]): Entity[] => {
    const by = new Map<string, Entity>();
    for (const c of cands) {
      const e = by.get(c.name.trim().toLowerCase()) ?? { name: c.name, ids: new Set<string>() };
      c.ids.forEach((i) => e.ids.add(i));
      by.set(c.name.trim().toLowerCase(), e);
    }
    // An entity with no chat ids (e.g. a person saved without a phone) can never be searched:
    // drop it before deciding "ambiguous" or "nothing found".
    return [...by.values()].filter((e) => e.ids.size > 0);
  };
  const pick = (all: Entity[]): Entity[] => {
    const ex = all.filter((e) => m.exact(e.name));
    return ex.length ? ex : all.filter((e) => m.loose(e.name));
  };
  let found = pick(entities([
    ...profile.trackedGroups.map((g) => ({ name: g.client, ids: [g.jid] })),
    ...profile.people.map((p) => ({ name: p.name, ids: personIds(db, p.phone, p.lid) })),
  ]));
  if (found.length === 0) {
    found = pick(entities(listChats(db).filter((c) => c.name).map((c) => ({ name: c.name!, ids: [c.id] }))));
  }
  const ids = [...new Set(found.flatMap((e) => [...e.ids]))];
  return found.length > 1 ? { ambiguous: found.map((e) => e.name), ids } : { ids };
}

export function chatIdsForClient(db: Db, profile: Profile, clientName: string): string[] {
  return resolveClient(db, profile, clientName).ids;
}

/** Who sent `m`: tagged name (with role), else the name saved in the owner's phone (with `db`), else their WhatsApp name. */
export function senderOf(m: NormalizedMessage, profile: Profile, db?: Db): string {
  const l = labelFor(profile, m.senderJid);
  return (l ? displayName(l) : undefined) ?? (db && !m.fromMe ? contactName(db, m.senderJid) : null) ?? m.senderName
    ?? (m.fromMe ? 'You' : m.senderJid.endsWith('@lid') ? 'unknown' : jidDigits(m.senderJid) || m.senderJid);
}

const NOUN = String.raw`(answer|determine|provide|find|tell|enough|mention|information|sources?|messages|chats|context|data)`;
const REFUSAL_RES: RegExp[] = [
  new RegExp(String.raw`\b(cannot|can't|can not|couldn't|could not|unable|not able|don't have|do not have|not possible)\b[^.\n]{0,80}\b${NOUN}\b`, 'i'),
  /\bno (relevant )?(information|mention|record)s?\b/i,
  /\b(don't|doesn't|do not|does not) (contain|mention|include|say|show)\b/i,
  /\bnot mentioned in the (provided )?(sources?|messages|chats)\b/i,
];
const isRefusal = (sentence: string): boolean => REFUSAL_RES.some((re) => re.test(sentence));

/** A refusal with nothing useful in it: no [n] citation, and every sentence a refusal (whatever its length). */
export function isVagueAnswer(text: string): boolean {
  const t = text.trim();
  if (!t || /\[\d+\]/.test(t)) return false;
  return t.split(/(?<=[.!?])\s+/).filter(Boolean).every(isRefusal);
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function buildNotFoundReply(a: {
  question: string; scopeNames: string[] | null; sinceDays: number | null;
  closest: NormalizedMessage[]; timezone: string; profile: Profile;
  /**
   * Where the closest messages come from: 'scope' (the chats and window searched; the default),
   * 'elsewhere' (outside the client's chats) or 'older' (all chats, before the window).
   */
  closestFrom?: 'scope' | 'elsewhere' | 'older';
}): string {
  const gist = clip(a.question.trim().replace(/\s+/g, ' ').replace(/[?\s]+$/, ''), 60).replace(/[?\s]+$/, '');
  const scope = a.scopeNames?.length ? `your chats with ${a.scopeNames.join(', ')}` : 'all your chats';
  const window = a.sinceDays ? ` from the last ${a.sinceDays} days` : '';
  const out = [`I looked through ${scope}${window} and didn't find anything about "${gist}".`];
  const closest = a.closest.slice(0, 3);
  if (closest.length) {
    const heading = { scope: 'Closest messages:', elsewhere: 'Elsewhere in your chats:', older: 'Older messages:' }[a.closestFrom ?? 'scope'];
    out.push('', heading);
    for (const m of closest) {
      const chat = m.chatName ?? (m.chatId.endsWith('@lid') ? 'a chat' : jidDigits(m.chatId) || m.chatId);
      const body = (m.text ?? m.mediaCaption ?? (m.mediaType ? `sent a ${m.mediaType}` : '')).replace(/\s+/g, ' ').trim();
      out.push(`• ${senderOf(m, a.profile)} in ${chat}, ${formatWhen(m.ts, a.timezone)}: "${clip(body, 80)}"`);
    }
  }
  const hasClient = !!a.scopeNames?.length;
  const example = a.profile.people[0]?.name ?? a.profile.trackedGroups[0]?.client ?? 'Sharma';
  const wider = `${gist} in the last ${a.sinceDays && a.sinceDays >= 30 ? 90 : 30} days`;
  const cands = hasClient
    ? a.sinceDays ? [wider, `${gist} from anyone`] : [`${gist} in the last 7 days`, `${gist} in the last 30 days`]
    : a.sinceDays ? [`${gist} from ${example}`, wider] : [`${gist} from ${example}`, `${gist} in the last 7 days`];
  const [s1, s2] = [...new Set(cands)];
  out.push('', `Try: "${s1}" or "${s2}"`);
  return out.join('\n');
}

export async function answerQuestion(
  deps: { db: Db; llm: LlmClient; profile: Profile; now?: () => number },
  question: string,
  opts: { scopeChatIds?: string[]; sourceMessageIds?: string[]; context?: string } = {},
): Promise<string> {
  const { db, llm, profile } = deps;
  const now = (deps.now ?? Date.now)();
  const ip = buildAskIntentPrompt(profile, question, opts.context);
  let intent: z.infer<typeof Intent>;
  try {
    intent = await llm.json({ ...ip, schema: Intent, priority: 'ask', size: 'small' });
  } catch (err) {
    if (!(err instanceof LlmFormatError)) throw err; // model unreachable: let the caller say so
    intent = PLAIN_SEARCH; // unusable output: just search the question as asked
  }

  const client = intent.client?.trim() || null;
  let scope: string[] | undefined = opts.scopeChatIds?.length ? opts.scopeChatIds : undefined;
  if (client && !scope) {
    const r = resolveClient(db, profile, client);
    if ('ambiguous' in r) {
      return `I found more than one match for "${client}": ${r.ambiguous.join(', ')}. Which one did you mean?`;
    }
    if (r.ids.length === 0) {
      return `I couldn't find any chats for "${client}". Check the name, or tag them with: tag <number> as client ${client}`;
    }
    scope = r.ids;
  }
  const since = intent.sinceDays ? now - intent.sinceDays * DAY_MS : undefined;
  const scopeNames: string[] | null = client ? [client]
    : scope ? [...new Set(scope.map((id) => getChat(db, id)?.name).filter((n): n is string => !!n))].slice(0, 3) : null;
  const notFound = (closest: NormalizedMessage[], closestFrom?: 'scope' | 'elsewhere' | 'older'): string => buildNotFoundReply({
    question, scopeNames: scopeNames?.length ? scopeNames : null, sinceDays: intent.sinceDays, closest,
    timezone: profile.timezone, profile, closestFrom,
  });

  const recents = scope
    ? scope.flatMap((id) => recentMessages(db, id, 5)).sort((a, b) => b.ts - a.ts)
    : [];
  const hits: { m: NormalizedMessage; note?: string }[] = [];
  const after: { m: NormalizedMessage }[] = [];
  if (intent.intent === 'open_items') {
    const kinds: (ItemKind | undefined)[] = intent.kinds.length ? intent.kinds : [undefined];
    for (const kind of kinds) {
      for (const it of listItems(db, { status: 'open', chatIds: scope, kind, since })) {
        const m = getMessage(db, it.sourceMessageId);
        if (!m) continue;
        hits.push({ m, note: `${it.kind}: ${it.summary}` });
        if (scope) for (const a of messagesAfter(db, it.chatId, m.ts, 3)) after.push({ m: a });
      }
    }
  } else {
    for (const m of await searchMessages(db, llm, { text: question, chatIds: scope, since, k: MAX_SOURCES })) hits.push({ m });
  }
  const gathered = new Map<string, { m: NormalizedMessage; note?: string }>();
  const add = (e: { m: NormalizedMessage; note?: string }): void => {
    const prev = gathered.get(e.m.id);
    if (prev) { prev.note ??= e.note; return; }
    if (gathered.size < MAX_SOURCES) gathered.set(e.m.id, { ...e });
  };
  // Scoped sources (the items the owner is asking about, plus what followed them) come first.
  for (const id of opts.sourceMessageIds ?? []) {
    const m = getMessage(db, id);
    if (!m) continue;
    add({ m });
    for (const a of messagesAfter(db, m.chatId, m.ts, 3)) add({ m: a });
  }
  // Priority: newest messages first so a fresh short reply is never crowded out, then hits, then follow-ups.
  recents.slice(0, 4).forEach((m) => add({ m }));
  hits.forEach(add);
  after.forEach(add);
  recents.slice(4).forEach((m) => add({ m }));
  const picked = [...gathered.values()].sort((a, b) => a.m.ts - b.m.ts);
  if (picked.length === 0) {
    // Closest messages come from the chats and window searched; only when those have none, from
    // everywhere, said plainly so they are not taken for the client's messages.
    let closest: NormalizedMessage[] = [];
    let from: 'scope' | 'elsewhere' | 'older' = 'scope';
    try {
      closest = await searchMessages(db, llm, { text: question, chatIds: scope, since, k: 3 });
      if (closest.length === 0 && (scope || since !== undefined)) {
        closest = await searchMessages(db, llm, { text: question, k: 3 });
        from = scope ? 'elsewhere' : 'older';
      }
    } catch { /* closest messages are best-effort */ }
    return notFound(closest, from);
  }

  const lines = picked.map(({ m }, i) => {
    const c = getChat(db, m.chatId);
    const chat = { id: m.chatId, type: m.chatType, name: m.chatName ?? c?.name ?? null, phoneJid: m.chatPhoneJid ?? c?.phone_jid ?? null };
    const { name, when, link } = pointerParts(chat, m.ts, profile.timezone);
    const media = m.mediaType && !m.text && !m.mediaCaption ? ` · sent a ${m.mediaType} — open chat` : '';
    return { n: i + 1, name, when, link, sender: senderOf(m, profile, db), media, body: m.text ?? m.mediaCaption ?? '' };
  });
  const srcs: AskSource[] = lines.map((l, i) => ({
    n: l.n,
    line: JSON.stringify({ chat: l.name, sender: l.sender, time: l.when, text: l.body || undefined, media: picked[i]!.m.mediaType ?? undefined }),
    note: picked[i]!.note,
  }));
  const ap = buildAnswerPrompt(profile, question, srcs, opts.context);
  let answer = (await llm.text({ ...ap, priority: 'ask', size: 'large' })).trim();
  if (isVagueAnswer(answer)) answer = notFound([]); // the Sources block below already lists the closest messages
  const block = lines.map((l) => `[${l.n}] ${l.name} · ${l.sender} · ${l.when}${l.link ? ` · ${l.link}` : ''}${l.media}`);
  return `${answer}\n\nSources:\n${block.join('\n')}`;
}
