import { z } from 'zod';
import type { NormalizedMessage } from '../types.js';
import { closeItem, getChat, insertExpectation, listItems } from '../db/repo.js';
import { buildCloseOwnPrompt } from '../llm/prompts.js';
import type { ItemDeps } from './classify.js';

const OwnSchema = z.object({
  expectsReply: z.boolean(),
  summary: z.string().default(''),
  addressesItemIds: z.array(z.number()).default([]),
});

/** Owner/team outbound message: close the items it addresses; record an expectation if it awaits a reply. */
export async function classifyOwnMessage(deps: ItemDeps, m: NormalizedMessage, priority: 'classify' | 'backfill' = 'classify'): Promise<void> {
  const { db, llm, profile } = deps;
  const open = listItems(db, { status: 'open', chatIds: [m.chatId] });
  const out = await llm.json({
    ...buildCloseOwnPrompt(profile, m, getChat(db, m.chatId), open),
    schema: OwnSchema, priority, size: 'small',
  });
  const closedBy = m.fromMe ? 'owner_reply' : 'team_reply';
  const valid = new Set(open.map((i) => i.id));
  db.transaction(() => {
    for (const id of new Set(out.addressesItemIds)) if (valid.has(id)) closeItem(db, id, closedBy, m.ts);
    if (out.expectsReply) {
      insertExpectation(db, { chatId: m.chatId, sourceMessageId: m.id, summary: out.summary, createdAt: m.ts });
    }
  })();
}
