import type { Item, NormalizedMessage } from '../types.js';
import { getChat, getItem, getMessage, messagesAfter, closeItem, setItemKind, chatPhoneJid } from '../db/repo.js';
import { addExample } from '../profile/profile.js';
import { answerQuestion, formatWhen, pointerParts, senderOf } from '../ask/answer.js';
import {
  DONE, KIND_NAMES, clean, commit, exampleLabel, labelAction, logUndoEntry, stash,
  type CommandDeps, type UndoPayload,
} from '../commands/commands.js';
import type { DigestRef } from './references.js';
import type { ItemVerb } from './shortcuts.js';
import type { DigestEntry } from '../db/repo.js';

const STALE_MS = 24 * 3600_000;
const FILE_NOT_TASK = "That one is a file, not a task — nothing to close.";

interface Resolved { entry: DigestEntry; item: Item | null }

const list = (ns: number[]): string => (ns.length === 1 ? `${ns[0]}` : `${ns.slice(0, -1).join(', ')} and ${ns[ns.length - 1]}`);

function describeMessage(m: NormalizedMessage, deps: CommandDeps): string {
  const profile = deps.getProfile();
  const body = m.text ?? m.mediaCaption ?? '';
  const media = m.mediaType ? `[${m.mediaType}${m.text || m.mediaCaption ? '' : ' — open the chat to view it'}]` : '';
  return `${senderOf(m, profile)} · ${formatWhen(m.ts, profile.timezone)}\n${[body, media].filter(Boolean).join(' ') || '(no text)'}`;
}

function showOne(deps: CommandDeps, r: Resolved): string {
  const messageId = r.item?.sourceMessageId ?? r.entry.messageId;
  const m = messageId ? getMessage(deps.db, messageId) : undefined;
  if (!m) return "I no longer have the original message for that one.";
  const profile = deps.getProfile();
  const parts = [describeMessage(m, deps)];
  for (const a of messagesAfter(deps.db, m.chatId, m.ts, 3)) {
    const body = a.text ?? a.mediaCaption ?? (a.mediaType ? `[${a.mediaType}]` : '');
    parts.push(`  ↳ ${senderOf(a, profile)} · ${formatWhen(a.ts, profile.timezone)}: ${body}`);
  }
  const c = getChat(deps.db, m.chatId);
  const chat = { id: m.chatId, type: m.chatType, name: m.chatName ?? c?.name ?? null, phoneJid: m.chatPhoneJid ?? chatPhoneJid(c, m.chatId) };
  const pp = pointerParts(chat, m.ts, profile.timezone);
  if (m.chatType === 'group') parts.push(`Group: "${pp.name}" — open it in WhatsApp`);
  else parts.push(pp.link || 'Open the chat in WhatsApp to see more.');
  return parts.join('\n');
}

export async function executeItemAction(
  deps: CommandDeps & { now: number },
  ref: DigestRef,
  numbers: number[],
  verb: ItemVerb,
): Promise<string> {
  const { db, now } = deps;
  const max = ref.entries.reduce((m, e) => Math.max(m, e.n), 0);
  const entries = numbers.map((n) => ref.entries.find((e) => e.n === n));
  if (entries.some((e) => !e)) {
    return max === 0 ? "That digest doesn't have any numbered items." : `That digest only has items 1–${max}.`;
  }
  const resolved: Resolved[] = (entries as DigestEntry[]).map((entry) => ({
    entry, item: entry.itemId === null ? null : getItem(db, entry.itemId) ?? null,
  }));

  if (verb.kind === 'show') {
    const blocks = resolved.map((r, i) => (resolved.length > 1 ? `*${numbers[i]}.*\n` : '') + showOne(deps, r));
    return blocks.join('\n\n');
  }

  if (verb.kind === 'question') {
    const chatIds = [...new Set(resolved.map((r) => r.entry.chatId))];
    const sourceMessageIds = resolved.map((r) => r.item?.sourceMessageId ?? r.entry.messageId).filter((x): x is string => !!x);
    const context = resolved.map((r) => r.entry.line).join('\n');
    return answerQuestion({ db, llm: deps.llm, profile: deps.getProfile(), now: () => now }, verb.text, {
      scopeChatIds: chatIds, sourceMessageIds, context,
    });
  }

  // done / label act on tasks, not files
  if (resolved.some((r) => !r.item)) {
    return resolved.every((r) => r.entry.itemId === null) ? FILE_NOT_TASK : "I can't find one of those items any more.";
  }
  const items = resolved.map((r, i) => ({ n: numbers[i]!, item: r.item! }));

  if (verb.kind === 'done') {
    const closed = items.filter((x) => x.item.status === 'closed').map((x) => x.n);
    if (closed.length) return `${list(closed)} ${closed.length === 1 ? 'was' : 'were'} already closed.`;
    const quoted = items.map((x) => JSON.stringify(clean(x.item.summary, 80))).join(', ');
    if (now - ref.sentAt > STALE_MS && !ref.quoted) {
      return stash(deps, now, `close ${items.length === 1 ? 'this item' : `these ${items.length} items`} from an older digest: ${quoted}`, { t: 'close', ids: items.map((x) => x.item.id) });
    }
    for (const x of items) closeItem(db, x.item.id, 'command', now);
    logUndoEntry(deps, now, { reopen: items.map((x) => x.item.id) });
    return DONE(`closed ${quoted}`);
  }

  // label
  let p = deps.getProfile();
  const undo: UndoPayload = { ops: [], reopen: [], kinds: [] };
  const notes: string[] = [];
  for (const x of items) {
    const m = getMessage(db, x.item.sourceMessageId);
    const excerpt = clean(m?.text ?? m?.mediaCaption ?? x.item.summary, 500);
    p = addExample(p, excerpt, exampleLabel(verb.label, x.item.kind));
    undo.ops!.push({ k: 'removeExample', id: p.examples[p.examples.length - 1]!.id });
    const act = labelAction(verb.label, x.item.kind);
    const name = JSON.stringify(clean(x.item.summary, 80));
    if (act === 'close' && x.item.status === 'open') {
      closeItem(db, x.item.id, 'command', now);
      undo.reopen!.push(x.item.id);
      notes.push(`closed ${name}`);
    } else if (act && act !== 'close' && act !== x.item.kind) {
      setItemKind(db, x.item.id, act);
      undo.kinds!.push({ id: x.item.id, kind: x.item.kind });
      notes.push(`marked ${name} as ${KIND_NAMES[act]}`);
    }
  }
  logUndoEntry(deps, now, undo);
  commit(deps, p);
  const learned = `learned from ${items.length === 1 ? 'that one' : `those ${items.length}`} that it's "${clean(verb.label, 60)}"`;
  return DONE([learned, ...notes].join(', and '));
}
