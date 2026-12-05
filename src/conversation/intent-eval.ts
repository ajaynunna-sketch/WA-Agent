// Scoring for the intent-matcher eval (scripts/eval-intents.ts): runs held-out phrasings through the
// same first steps as a real message (exact shortcuts, then the meaning-based matcher) and summarises
// how often the owner would have been understood. Pure apart from the matcher it is given.
import { z } from 'zod';
import { INTENT_IDS, type IntentId } from './intent-bank.js';
import type { IntentMatcher } from './intents.js';
import { matchShortcut, type Shortcut, type ShortcutCtx } from './shortcuts.js';

export const EvalPhrase = z.object({
  text: z.string().min(1),
  expect: z.enum(INTENT_IDS),
  lang: z.enum(['en', 'hi', 'te', 'ta']),
  script: z.enum(['latin', 'native']),
  /** A hard negative: worded like a command, but it should not trigger that command. */
  hard: z.boolean().optional(),
});
export type EvalPhrase = z.infer<typeof EvalPhrase>;
export const EvalPhrases = z.array(EvalPhrase);

/** How many misses the report lists. */
export const WORST_MISSES = 15;

/** Text compared for "is this phrasing already in the bank": lower case, letters/digits only. */
export const evalKey = (t: string): string =>
  t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();

/** The intent a shortcut carries out; null for an acknowledgement or an option choice. */
export function shortcutIntent(s: Shortcut): IntentId | null {
  switch (s.t) {
    case 'confirm': case 'cancel': case 'undo': case 'help': case 'list_groups': case 'show_learned': case 'whos_who':
      return s.t;
    case 'digest': return 'digest_now';
    case 'persona': return 'about_me';
    case 'items':
      return s.verb.kind === 'done' ? 'items_done' : s.verb.kind === 'show' ? 'items_show'
        : s.verb.kind === 'label' ? 'items_label' : 'question';
    case 'command': {
      const c = s.cmd;
      if (c.type === 'set_digest') return c.times?.length ? 'digest_times' : 'digest_length';
      if (c.type === 'add_rule' || c.type === 'correction') return 'teach_rule';
      if (c.type === 'digest_now') return 'digest_now';
      return (INTENT_IDS as readonly string[]).includes(c.type) ? (c.type as IntentId) : null;
    }
    case 'ack': case 'choose': return null;
  }
}

/** shortcut: an exact shortcut answered; act / check / none: the matcher's decision (none = falls through to understand). */
export type EvalSource = 'shortcut' | 'act' | 'check' | 'none';

export interface EvalResult {
  phrase: EvalPhrase;
  source: EvalSource;
  /** The intent the shortcut or the matcher picked (for none: its best guess; null when nothing came back). */
  got: IntentId | null;
  score: number | null;
  margin: number | null;
  /** A shortcut, act or check on the expected intent. */
  correct: boolean;
}

export async function evaluatePhrases(
  phrases: readonly EvalPhrase[],
  deps: { matcher: IntentMatcher; shortcutCtx: ShortcutCtx; onProgress?: (done: number, total: number) => void },
): Promise<EvalResult[]> {
  const out: EvalResult[] = [];
  for (const phrase of phrases) {
    const s = matchShortcut(phrase.text, deps.shortcutCtx);
    if (s) {
      const got = shortcutIntent(s);
      out.push({ phrase, source: 'shortcut', got, score: null, margin: null, correct: got === phrase.expect });
    } else {
      const m = await deps.matcher.match(phrase.text);
      const source: EvalSource = m?.decision ?? 'none';
      out.push({
        phrase, source, got: m?.intent ?? null, score: m?.score ?? null, margin: m?.margin ?? null,
        correct: source !== 'none' && m?.intent === phrase.expect,
      });
    }
    deps.onProgress?.(out.length, phrases.length);
  }
  return out;
}

export interface EvalGroup { key: string; n: number; correct: number; accuracy: number; act: number; check: number; none: number; shortcut: number }

export interface EvalReport {
  total: number;
  correct: number;
  accuracy: number;
  /** Shares of all phrases (0–1). */
  rates: Record<EvalSource, number>;
  /** Phrases where a shortcut or a confident match would have done something other than what was meant. */
  wrongActs: number;
  perIntent: EvalGroup[];
  perLanguage: EvalGroup[];
  hardNegatives: { n: number; correct: number; accuracy: number };
  worstMisses: EvalResult[];
  results: EvalResult[];
}

const ratio = (a: number, b: number): number => (b === 0 ? 0 : a / b);
const langKey = (p: EvalPhrase): string => (p.script === 'native' ? `${p.lang} (native script)` : p.lang);
const LANG_ORDER = ['en', 'hi', 'te', 'ta', 'hi (native script)', 'te (native script)', 'ta (native script)'];

function group(results: readonly EvalResult[], keyOf: (r: EvalResult) => string, order: readonly string[]): EvalGroup[] {
  const by = new Map<string, EvalGroup>();
  for (const r of results) {
    const key = keyOf(r);
    const g = by.get(key) ?? { key, n: 0, correct: 0, accuracy: 0, act: 0, check: 0, none: 0, shortcut: 0 };
    g.n++;
    if (r.correct) g.correct++;
    g[r.source]++;
    by.set(key, g);
  }
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  return [...by.values()]
    .map((g) => ({ ...g, accuracy: ratio(g.correct, g.n) }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
}

export function summarise(results: readonly EvalResult[]): EvalReport {
  const total = results.length;
  const correct = results.filter((r) => r.correct).length;
  const count = (s: EvalSource) => results.filter((r) => r.source === s).length;
  const acted = (r: EvalResult) => (r.source === 'act' || r.source === 'shortcut') && r.got !== null && !r.correct;
  const hard = results.filter((r) => r.phrase.hard);
  const hardCorrect = hard.filter((r) => r.correct).length;
  const worstMisses = results
    .filter((r) => !r.correct)
    .sort((a, b) => Number(acted(b)) - Number(acted(a)) || (b.score ?? -1) - (a.score ?? -1))
    .slice(0, WORST_MISSES);
  return {
    total, correct, accuracy: ratio(correct, total),
    rates: { shortcut: ratio(count('shortcut'), total), act: ratio(count('act'), total), check: ratio(count('check'), total), none: ratio(count('none'), total) },
    wrongActs: results.filter(acted).length,
    perIntent: group(results, (r) => r.phrase.expect, INTENT_IDS),
    perLanguage: group(results, (r) => langKey(r.phrase), LANG_ORDER),
    hardNegatives: { n: hard.length, correct: hardCorrect, accuracy: ratio(hardCorrect, hard.length) },
    worstMisses,
    results: [...results],
  };
}

const pct = (x: number): string => `${Math.round(x * 100)}%`;
const num = (x: number | null): string => (x === null ? '-' : x.toFixed(2));
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function table(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ').trimEnd();
  return [line(head), line(widths.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

const groupRows = (gs: readonly EvalGroup[]): string[][] =>
  gs.map((g) => [g.key, String(g.n), pct(g.accuracy), String(g.shortcut), String(g.act), String(g.check), String(g.none)]);
const GROUP_HEAD = ['', 'phrases', 'understood', 'shortcut', 'act', 'check', 'none'];

export function formatReport(r: EvalReport, o: { embedModel: string }): string {
  const out: string[] = [];
  out.push(`Intent matcher check — embedding model: ${o.embedModel}`);
  out.push('');
  out.push(`Overall: ${r.correct} of ${r.total} understood (${pct(r.accuracy)})`);
  out.push(`  Instant shortcut: ${pct(r.rates.shortcut)}   Acted: ${pct(r.rates.act)}   Asked to check: ${pct(r.rates.check)}   Fell through to the slower step: ${pct(r.rates.none)}`);
  out.push(`  Acted on the wrong thing: ${r.wrongActs}`);
  out.push(`  Command-like questions handled right (hard negatives): ${r.hardNegatives.correct} of ${r.hardNegatives.n}`);
  out.push('');
  out.push('By language');
  out.push(table(GROUP_HEAD, groupRows(r.perLanguage)));
  out.push('');
  out.push('By intent');
  out.push(table(GROUP_HEAD, groupRows(r.perIntent)));
  out.push('');
  out.push(`Worst misses (wrong actions first, then the most confident)`);
  out.push(r.worstMisses.length === 0 ? '  none' : table(
    ['text', 'lang', 'expected', 'got', 'how', 'score', 'margin'],
    r.worstMisses.map((m) => [clip(m.phrase.text, 48), langKey(m.phrase), m.phrase.expect, m.got ?? '-', m.source, num(m.score), num(m.margin)]),
  ));
  return out.join('\n');
}
