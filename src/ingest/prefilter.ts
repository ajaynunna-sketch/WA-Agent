import type { NormalizedMessage } from '../types.js';

const ACKS = new Set(['ok', 'okay', 'k', 'thanks', 'thank you', 'thx', '👍', 'noted', 'sure', 'done', 'yes', 'no', 'hmm']);

/** Cheap gate: is this message worth sending to the model at all? */
export function shouldClassify(m: NormalizedMessage): boolean {
  if (m.mediaType === 'sticker') return false;
  const raw = (m.text ?? m.mediaCaption ?? '').trim();
  if (!raw) return false;
  const lowered = raw.toLowerCase();
  const noTrailing = lowered.replace(/[\s\p{P}]+$/u, '');
  if (ACKS.has(lowered) || ACKS.has(noTrailing)) return false;
  // Letters/digits only; empty means emoji/punctuation-only.
  const core = lowered.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (core.length === 0) return false;
  if (raw.length <= 3 || core.length <= 3) return false;
  if (ACKS.has(core)) return false;
  // Every word an ack ("ok thanks")
  if (core.split(' ').every((w) => ACKS.has(w))) return false;
  return true;
}
