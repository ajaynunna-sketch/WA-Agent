import { z } from 'zod';
import type { Db } from '../db/schema.js';
import type { LlmClient, NormalizedMessage, Priority } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { labelFor } from '../profile/profile.js';
import {
  closeExpectation, getChat, hasItemForMessage, insertItem, listItems, listOpenExpectations, markItemStale, setClassifyStatus,
} from '../db/repo.js';
import { buildClassifyPrompt } from '../llm/prompts.js';

export interface ItemDeps { db: Db; llm: LlmClient; profile: Profile }

const DAY_MS = 86_400_000;

const ClassifySchema = z.object({
  results: z.array(z.object({
    messageId: z.string(),
    kind: z.enum(['request', 'lead', 'expected_reply', 'none']),
    summary: z.string().default(''),
  })),
});

export function isTeam(profile: Profile, senderJid: string): boolean {
  return labelFor(profile, senderJid)?.label === 'team';
}

export async function classifyBatch(deps: ItemDeps, msgs: NormalizedMessage[], priority: Priority): Promise<void> {
  if (msgs.length === 0) return;
  const { db, llm, profile } = deps;
  const prompt = buildClassifyPrompt(profile, msgs, (id) => getChat(db, id));
  const out = await llm.json({ ...prompt, schema: ClassifySchema, priority, size: 'small' });
  const byId = new Map(msgs.map((m) => [m.id, m]));
  const seen = new Set<string>();
  db.transaction(() => {
    for (const r of out.results) {
      const m = byId.get(r.messageId);
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      if ((r.kind === 'request' || r.kind === 'lead' || r.kind === 'expected_reply') && hasItemForMessage(db, m.id, r.kind)) continue; // retry/reprocess: already recorded
      if (r.kind === 'request' || r.kind === 'lead') {
        insertItem(db, { chatId: m.chatId, sourceMessageId: m.id, kind: r.kind, summary: r.summary, openedAt: m.ts });
      } else if (r.kind === 'expected_reply') {
        // The oldest open expectation in the chat is answered. The expected_reply item itself is
        // inserted OPEN so digests can list "Replies you were expecting"; it is closed when the owner
        // next replies (classifyOwnMessage addressesItemIds) or by stale expiry.
        const oldest = listOpenExpectations(db, m.chatId)[0];
        if (oldest) {
          closeExpectation(db, oldest.id, m.ts);
          insertItem(db, { chatId: m.chatId, sourceMessageId: m.id, kind: 'expected_reply', summary: r.summary, openedAt: m.ts });
        }
      }
    }
    for (const m of msgs) setClassifyStatus(db, m.id, 'done');
  })();
}

export function expireStale(db: Db, profile: Profile, now: number): number {
  const cutoff = now - profile.staleAfterDays * DAY_MS;
  const stale = listItems(db, { status: 'open', openedBefore: cutoff });
  for (const i of stale) markItemStale(db, i.id, now);
  return stale.length;
}
