import type { Db } from '../db/schema.js';
import { clearPendingActions, insertPendingAction, latestPendingAction } from '../db/repo.js';
import { contentWords } from './references.js';
import type { ItemVerb } from './shortcuts.js';
import type { OwnerAction } from './types.js';
import type { IntentId } from './intent-bank.js';

export const CLARIFY_TTL_MS = 10 * 60_000;
export const MAX_OPTIONS = 3;

export interface ClarifyOption { label: string; action: OwnerAction }
/** "Which number is it in the digest?": a bare number reply acts with `verb` on that item of digest `digestId`. */
export interface ItemPick { verb: ItemVerb; digestId: number }
/** "I think you want to … — is that right?": the matched intent and the owner's words, learned on a yes. */
export interface IntentCheck { intent: IntentId; text: string }
export interface Clarification { question: string; options: ClarifyOption[]; pick?: ItemPick; check?: IntentCheck }
interface ClarifyPayload extends Clarification { kind: 'clarify' }

/** Replaces any pending action with this question and returns the text to send. */
export function askClarification(db: Db, now: number, question: string, options: ClarifyOption[], maxOptions = MAX_OPTIONS): string {
  const opts = options.slice(0, maxOptions);
  clearPendingActions(db);
  insertPendingAction(db, now, { kind: 'clarify', question, options: opts } satisfies ClarifyPayload);
  return `${question}\n${opts.map((o, i) => `${i + 1}) ${o.label}`).join('\n')}\nReply with the number.`;
}

/** Asks for an item's digest number; the reply's number is acted on with `pick.verb`. */
export function askItemNumber(db: Db, now: number, question: string, pick: ItemPick): string {
  clearPendingActions(db);
  insertPendingAction(db, now, { kind: 'clarify', question, options: [], pick } satisfies ClarifyPayload);
  return question;
}

/** Stores a one-option clarification for an intent check and returns the question to send. */
export function askIntentCheck(db: Db, now: number, describe: string, action: OwnerAction, check: IntentCheck): string {
  const question = `I think you want to ${describe} — is that right?`;
  clearPendingActions(db);
  insertPendingAction(db, now, { kind: 'clarify', question, options: [{ label: describe, action }], check } satisfies ClarifyPayload);
  return question;
}

export function pendingClarification(db: Db, now: number): Clarification | null {
  const row = latestPendingAction<Partial<ClarifyPayload>>(db);
  if (!row || row.payload.kind !== 'clarify' || !row.payload.options) return null;
  if (now - row.createdAt > CLARIFY_TTL_MS) return null;
  return {
    question: row.payload.question ?? '', options: row.payload.options,
    ...(row.payload.pick ? { pick: row.payload.pick } : {}),
    ...(row.payload.check ? { check: row.payload.check } : {}),
  };
}

/** The item number in a reply to "which number is it?": "3", "#3", "item 3", "it's 3", "number 3". */
export function pickedNumber(text: string): number | null {
  const m = /^(?:(?:it'?s|its|it is|item|number|no\.?|the)\s+)*#?(\d{1,3})(?:\s+(?:one|please))?[.!]?$/
    .exec(text.trim().toLowerCase().replace(/[‘’]/g, "'"));
  const n = m ? Number(m[1]) : 0;
  return n > 0 ? n : null;
}

const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3 };
const QUESTION_START = /^(what|who|when|where|why|how|has|have|did|does|is|are|can|could|should)\b/;

/** Resolves only a bare reference to one option: its number, an ordinal, or (a few of) its words. */
export function resolveChoice(pending: Clarification, text: string): OwnerAction | null {
  const t = text.trim().toLowerCase();
  const num = /^(?:option\s+)?#?(\d+)\s*[).]?$/.exec(t);
  if (num) return pending.options[Number(num[1]) - 1]?.action ?? null;
  const ord = /^(?:(?:the|option)\s+)?(first|second|third)(?:\s+(?:one|option))?[.!]?$/.exec(t);
  if (ord) return pending.options[ORDINALS[ord[1]!]! - 1]?.action ?? null;
  if (t.includes('?') || QUESTION_START.test(t)) return null;
  const tokens = t.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length > 5) return null;
  const want = contentWords(t);
  if (want.size === 0) return null;
  const hits = pending.options.filter((o) => {
    const have = contentWords(o.label);
    return [...want].every((w) => have.has(w));
  });
  return hits.length === 1 ? hits[0]!.action : null;
}
