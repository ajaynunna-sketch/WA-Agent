import type { Db } from '../db/schema.js';
import type { LlmClient, NormalizedMessage } from '../types.js';
import { getMessage, knnMessages } from '../db/repo.js';

export type ScoredMessage = NormalizedMessage & { score: number };

export async function searchMessages(
  db: Db,
  llm: LlmClient,
  q: { text: string; chatIds?: string[]; since?: number; k?: number },
): Promise<ScoredMessage[]> {
  const k = q.k ?? 12;
  const [vec] = await llm.embed([q.text], 'ask');
  if (!vec) return [];
  const chats = q.chatIds ? new Set(q.chatIds) : undefined;
  const out: ScoredMessage[] = [];
  for (const hit of knnMessages(db, vec, k * 5)) {
    const m = getMessage(db, hit.id);
    if (!m) continue;
    if (chats && !chats.has(m.chatId)) continue;
    if (q.since !== undefined && m.ts < q.since) continue;
    out.push({ ...m, score: 1 / (1 + hit.distance) });
    if (out.length >= k) break;
  }
  return out;
}
