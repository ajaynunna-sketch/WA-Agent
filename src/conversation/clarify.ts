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

export function resolveChoice(pending: Clarification, text: string): OwnerAction | null {
  const t = text.trim().toLowerCase();
  const num = /^#?(\d+)\s*[).]?$/.exec(t);
  if (num) return pending.options[Number(num[1]) - 1]?.action ?? null;
  const ord = t.match(/[a-z]+/g)?.find((w) => w in ORDINALS);
  if (ord) return pending.options[ORDINALS[ord]! - 1]?.action ?? null;
  const want = contentWords(t);
  const hits = pending.options.filter((o) => {
    for (const w of contentWords(o.label)) if (want.has(w)) return true;
    return false;
  });
  return hits.length === 1 ? hits[0]!.action : null;
}
