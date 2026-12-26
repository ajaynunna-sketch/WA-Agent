import type { Db } from '../db/schema.js';
import { callKind, callerName, dedupeCalls } from '../conversation/calls.js';
import type { Item, LlmClient, NormalizedMessage } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { displayName, labelFor } from '../profile/profile.js';
import { chatPhoneJid, contactName, type DigestEntry, getChat, listChats, listCalls, listItems, messagesBetween, type Chat } from '../db/repo.js';
import { expireStale } from '../items/classify.js';
import { formatWhen, pointerParts } from '../ask/answer.js';
import { buildDigestPrompt } from '../llm/prompts.js';

const MAX_LLM_MESSAGES = 200;
const BULLETS = { short: 5, medium: 10, long: 20 } as const;

export function splitForWhatsApp(text: string, max = 3500): string[] {
  const out: string[] = [];
  let cur = '';
  const push = (piece: string, sep: string): void => {
    if (cur === '') { cur = piece; return; }
    if (cur.length + sep.length + piece.length <= max) { cur += sep + piece; return; }
    out.push(cur);
    cur = piece;
  };
  for (const para of text.split('\n\n')) {
    if (para.length <= max) { push(para, '\n\n'); continue; }
    // Paragraph too big: flush, then pack by lines.
    if (cur) { out.push(cur); cur = ''; }
    for (const line of para.split('\n')) {
      if (line.length <= max) { push(line, '\n'); continue; }
      if (cur) { out.push(cur); cur = ''; }
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
    }
  }
  if (cur) out.push(cur);
  return out;
}

const relAge = (ms: number): string => {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  if (mins < 60) return 'just now';
  const h = Math.floor(mins / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
};

const hhmm = (ts: number, tz: string): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ts));

const SEPARATOR = '━━━━━━━━━━━━━━━';

export async function buildDigest(
  deps: { db: Db; llm: LlmClient; profile: Profile; now?: number | (() => number) },
  period: { start: number; end: number },
  opts: { catchingUp?: boolean; /** Set for an asked-for window ("last 2 days"): every section is limited to it. */ windowLabel?: string } = {},
): Promise<{ chunks: string[]; entries: DigestEntry[] }> {
  const { db, llm, profile } = deps;
  const now = typeof deps.now === 'function' ? deps.now() : deps.now ?? Date.now();
  expireStale(db, profile, now);

  const chatCache = new Map<string, Chat | undefined>();
  const chatOf = (id: string): Chat | undefined => {
    if (!chatCache.has(id)) chatCache.set(id, getChat(db, id));
    return chatCache.get(id);
  };
  // Chats keyed by LID are labelled / muted / linked through their stored phone JID.
  const phoneOf = (id: string): string | null => chatPhoneJid(chatOf(id), id);
  const labelOf = (id: string) => { const pj = phoneOf(id); return labelFor(profile, pj ?? id); };
  const isMuted = (id: string): boolean => {
    const pj = phoneOf(id);
    return profile.muted.includes(id) || (!!pj && profile.muted.includes(pj)) || labelOf(id)?.label === 'muted';
  };
  const isPriority = (id: string): boolean => {
    const l = labelOf(id)?.label;
    return l === 'client' || l === 'vip' || !!chatOf(id)?.tracked;
  };
  const chatLabel = (id: string, fallback?: NormalizedMessage): string => {
    const c = chatOf(id);
    const g = profile.trackedGroups.find((x) => x.jid === id);
    const client = g?.client ?? (c?.tracked ? c.client : null);
    if (client) return `${client} · ${g?.purpose ?? c?.purpose ?? 'tracked'} group`;
    const l = labelOf(id);
    if (l) return displayName(l);
    return pointerParts(
      { id, type: c?.type ?? fallback?.chatType ?? 'individual', name: c?.name ?? fallback?.chatName ?? null, phoneJid: phoneOf(id) },
      0, profile.timezone,
    ).name;
  };
  // WhatsApp formatting: *bold* names, _italic_ age. The summary stays verbatim (corrections match on it).
  // Numbered continuously across sections, in display order; every numbered line gets an entry.
  const entries: DigestEntry[] = [];
  const numbered = (e: Omit<DigestEntry, 'n' | 'line'>, text: (n: number) => string): string => {
    const n = entries.length + 1;
    const line = text(n);
    entries.push({ ...e, n, line });
    return line;
  };
  const itemLine = (i: Item): string => numbered(
    { itemId: i.id, messageId: i.sourceMessageId, chatId: i.chatId },
    (n) => `${n}. *${chatLabel(i.chatId)}* — ${i.summary}  _(${relAge(now - i.openedAt)})_`,
  );

  const inPeriod = (ts: number): boolean => ts >= period.start && ts <= period.end;
  const live = (items: Item[]): Item[] => items.filter((i) => !isMuted(i.chatId));

  const openRequests = live(listItems(db, { status: 'open', kind: 'request' }));
  // A scheduled digest lists every open request (they are still open loops); an asked-for window
  // ("digest for the last 2 days") limits them to requests that arrived in that window.
  const inWindow = (i: Item): boolean => !opts.windowLabel || (i.openedAt >= period.start && i.openedAt <= period.end);
  const waiting = openRequests.filter((i) => isPriority(i.chatId) && inWindow(i));
  const otherRequests = openRequests.filter((i) => !isPriority(i.chatId) && inWindow(i));
  const leads = live(listItems(db, { status: 'open', kind: 'lead', since: period.start })).filter((i) => i.openedAt <= period.end);
  const expected = live(listItems(db, { status: 'open', kind: 'expected_reply', since: period.start })).filter((i) => i.openedAt <= period.end);
  const stale = live(listItems(db, { status: 'stale' })).filter((i) => i.closedAt !== null && inPeriod(i.closedAt) && inWindow(i));

  const listedSources = new Set([...waiting, ...leads, ...expected, ...otherRequests, ...stale].map((i) => i.sourceMessageId));

  // Period activity, split into media lines (client/tracked chats) and LLM input.
  // Muted chats (profile list + chats of people labelled muted) are left out in SQL, before the limit.
  const mutedIds = [...new Set([...profile.muted, ...listChats(db).map((c) => c.id).filter(isMuted)])];
  const recent = messagesBetween(db, period.start, period.end, MAX_LLM_MESSAGES * 3, { excludeChatIds: mutedIds })
    .filter((m) => !m.fromMe && !isMuted(m.chatId));
  // Missed calls get their own section; they are neither media lines nor LLM input.
  const calls = dedupeCalls(listCalls(db, period.start, period.end).filter((m) => !isMuted(m.chatId)));
  const callIds = new Set(recent.filter((m) => m.mediaType === 'call').map((m) => m.id));
  const mediaMsgs = recent.filter((m) => m.mediaType && m.mediaType !== 'call' && isPriority(m.chatId) && !listedSources.has(m.id));
  const mediaIds = new Set(mediaMsgs.map((m) => m.id));
  const llmMsgs = recent
    .filter((m) => !listedSources.has(m.id) && !mediaIds.has(m.id) && !callIds.has(m.id))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_LLM_MESSAGES)
    .sort((a, b) => a.ts - b.ts);

  const sections: string[] = [];
  const section = (head: string, lines: string[], count?: number): void => {
    if (lines.length) sections.push([count === undefined ? head : `${head} (${count})`, ...lines].join('\n'));
  };

  section('📌 *WAITING ON YOU*', waiting.map(itemLine), waiting.length); // listItems is ordered oldest first
  section('🎯 *NEW LEADS*', leads.map(itemLine), leads.length);
  section('↩️ *REPLIES YOU WERE EXPECTING*', expected.map(itemLine), expected.length);
  // Open requests from other chats are numbered too, so the owner can act on them. They can pile up,
  // so only the newest few are listed (as many as the digest length allows); the rest are counted.
  const cap = BULLETS[profile.digest.maxLength];
  const shownOther = [...otherRequests].sort((a, b) => b.openedAt - a.openedAt || b.id - a.id).slice(0, cap);
  const moreOther = otherRequests.length - shownOther.length;
  section('📋 *OTHER REQUESTS*', [
    ...shownOther.map(itemLine),
    ...(moreOther > 0 ? [`+${moreOther} more — ask "other requests" to see all`] : []),
  ], otherRequests.length);

  const shownCalls = calls.slice(-cap); // the newest ones, still in time order
  section('📞 *MISSED CALLS*', [
    ...shownCalls.map((m) => {
      const c = chatOf(m.chatId);
      const { link } = pointerParts({ id: m.chatId, type: c?.type ?? m.chatType, name: c?.name ?? null, phoneJid: phoneOf(m.chatId) }, m.ts, profile.timezone);
      return `• *${callerName(chatLabel(m.chatId, m))}* — ${callKind(m.text)} at ${hhmm(m.ts, profile.timezone)}${link ? ` · ${link}` : ''}`;
    }),
    ...(calls.length > shownCalls.length ? [`+${calls.length - shownCalls.length} more — ask "missed calls today" to see all`] : []),
  ], calls.length);

  const elseLines: string[] = [];
  if (llmMsgs.length) {
    const lines = llmMsgs.map((m) => JSON.stringify({
      chat: chatLabel(m.chatId, m), sender: displayName(labelFor(profile, m.senderJid) ?? { name: contactName(db, m.senderJid) ?? m.senderName ?? '' }) || 'unknown',
      time: formatWhen(m.ts, profile.timezone), text: m.text ?? m.mediaCaption ?? '',
      media: m.mediaType ?? undefined,
    }));
    const p = buildDigestPrompt(profile, lines, BULLETS[profile.digest.maxLength]);
    try {
      const t = (await llm.text({ ...p, priority: 'digest', size: 'large' })).trim();
      if (t) elseLines.push(t);
    } catch {
      elseLines.push('(Summary unavailable right now.)');
    }
  }
  for (const m of [...mediaMsgs].sort((a, b) => a.ts - b.ts)) {
    const c = chatOf(m.chatId);
    const { link } = pointerParts({ id: m.chatId, type: c?.type ?? m.chatType, name: c?.name ?? null, phoneJid: phoneOf(m.chatId) }, m.ts, profile.timezone);
    elseLines.push(numbered(
      { itemId: null, messageId: m.id, chatId: m.chatId },
      (n) => `${n}. 📎 *${chatLabel(m.chatId, m)}* sent ${/^[aeiou]/.test(m.mediaType!) ? 'an' : 'a'} ${m.mediaType} at ${hhmm(m.ts, profile.timezone)} — open chat${link ? ` ${link}` : ''}`,
    ));
  }
  section('💬 *EVERYTHING ELSE*', elseLines);
  section('🕸️ *GONE STALE*', stale.map(itemLine), stale.length);

  const head: string[] = [];
  if (profile.trial) head.push('🧪 Trial digest — reply with corrections anytime.');
  if (opts.catchingUp) head.push('⏳ Still catching up on history.');
  head.push(opts.windowLabel ? `📅 *Digest for ${opts.windowLabel}*` : `📅 *Digest · ${formatWhen(now, profile.timezone)}*`);
  const body = sections.length ? sections : [`✅ Nothing new since ${formatWhen(period.start, profile.timezone)}.`];
  return { chunks: splitForWhatsApp([head.join('\n'), ...body].join(`\n${SEPARATOR}\n`)), entries };
}
