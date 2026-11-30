import type { Db } from '../db/schema.js';
import type { LlmClient, NormalizedMessage } from '../types.js';
import { getMessage, knnMessages, searchScopedMessages } from '../db/repo.js';

export type ScoredMessage = NormalizedMessage & { score: number };

export async function searchMessages(
  db: Db,
  llm: LlmClient,
  q: { text: string; chatIds?: string[]; since?: number; k?: number },
): Promise<ScoredMessage[]> {
  const k = q.k ?? 12;
  const [vec] = await llm.embed([q.text], 'ask');
  if (!vec) return [];
  const hits = q.chatIds
    ? searchScopedMessages(db, vec, q.chatIds, q.since, k)
    : knnMessages(db, vec, k * 5);
  const out: ScoredMessage[] = [];
  for (const hit of hits) {
    const m = getMessage(db, hit.id);
    if (!m) continue;
    if (q.since !== undefined && m.ts < q.since) continue;
    out.push({ ...m, score: 1 - hit.distance });
    if (out.length >= k) break;
  }
  return out;
}
