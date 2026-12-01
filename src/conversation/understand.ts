import { z } from 'zod';
import { LlmFormatError } from '../llm/client.js';
import type { LlmClient } from '../types.js';
import type { Profile } from '../profile/profile.js';
import { buildUnderstandPrompt } from '../llm/prompts.js';
import type { DigestRef } from './references.js';

export type UnderstandKind = 'question' | 'items' | 'feedback' | 'setting' | 'persona' | 'digest' | 'help' | 'unclear';
export interface Understanding {
  kind: UnderstandKind;
  items: number[];
  verb?: 'show' | 'done' | 'label' | 'question';
  label?: string;
  sinceHours?: number;
  alternatives: string[];
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v.trim()) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const optString = z.preprocess((v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined), z.string().optional()).catch(undefined);

const Raw = z.object({
  kind: z.enum(['question', 'items', 'feedback', 'setting', 'persona', 'digest', 'help', 'unclear']).catch('unclear'),
  items: z.preprocess((v) => (Array.isArray(v) ? v : typeof v === 'number' || typeof v === 'string' ? [v] : []),
    z.array(z.unknown())).transform((a) => a.map(num).filter((n): n is number => n !== null && Number.isInteger(n))).catch([]),
  verb: z.enum(['show', 'done', 'label', 'question']).optional().catch(undefined),
  label: optString,
  sinceHours: z.preprocess((v) => { const n = num(v); return n !== null && n > 0 ? n : undefined; }, z.number().optional()).catch(undefined),
  alternatives: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
    .transform((a) => a.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()).slice(0, 3)).catch([]),
});

const UNCLEAR: Understanding = { kind: 'unclear', items: [], alternatives: [] };

/** One small-model call. Bad model output becomes "unclear"; transport errors propagate. */
export async function understand(
  llm: LlmClient, profile: Profile, text: string, ctx: { ref: DigestRef | null; quotedText: string | null; now?: number },
): Promise<Understanding> {
  const entries = ctx.ref?.entries ?? [];
  const { system, user } = buildUnderstandPrompt(profile, text, {
    entries, quotedText: ctx.quotedText, ...(ctx.now !== undefined ? { now: ctx.now } : {}),
  });
  let raw: z.infer<typeof Raw>;
  try {
    raw = await llm.json({ system, user, schema: Raw, priority: 'ask', size: 'understand' });
  } catch (e) {
    if (e instanceof LlmFormatError) return { ...UNCLEAR };
    throw e;
  }
  const valid = new Set(entries.map((e) => e.n));
  const out: Understanding = {
    kind: raw.kind,
    items: [...new Set(raw.items.filter((n) => valid.has(n)))],
    alternatives: raw.alternatives,
  };
  if (raw.verb) out.verb = raw.verb;
  if (raw.label) out.label = raw.label;
  if (raw.sinceHours !== undefined) out.sinceHours = raw.sinceHours;
  return out;
}
