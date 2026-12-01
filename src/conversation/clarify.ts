import type { Db } from '../db/schema.js';
import { clearPendingActions, insertPendingAction, latestPendingAction } from '../db/repo.js';
import { contentWords } from './references.js';
import type { OwnerAction } from './types.js';

export const CLARIFY_TTL_MS = 10 * 60_000;
const MAX_OPTIONS = 3;

export interface ClarifyOption { label: string; action: OwnerAction }
export interface Clarification { question: string; options: ClarifyOption[] }
interface ClarifyPayload extends Clarification { kind: 'clarify' }

/** Replaces any pending action with this question and returns the text to send. */
export function askClarification(db: Db, now: number, question: string, options: ClarifyOption[]): string {
  const opts = options.slice(0, MAX_OPTIONS);
  clearPendingActions(db);
  insertPendingAction(db, now, { kind: 'clarify', question, options: opts } satisfies ClarifyPayload);
  return `${question}\n${opts.map((o, i) => `${i + 1}) ${o.label}`).join('\n')}\nReply with the number.`;
}

export function pendingClarification(db: Db, now: number): Clarification | null {
  const row = latestPendingAction<Partial<ClarifyPayload>>(db);
  if (!row || row.payload.kind !== 'clarify' || !row.payload.options) return null;
  if (now - row.createdAt > CLARIFY_TTL_MS) return null;
  return { question: row.payload.question ?? '', options: row.payload.options };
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
