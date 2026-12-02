import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { INTENT_BANK, INTENT_IDS, type IntentId } from '../../src/conversation/intent-bank.js';
import { createIntentMatcher } from '../../src/conversation/intents.js';
import {
  EvalPhrases, evalKey, evaluatePhrases, formatReport, shortcutIntent, summarise, WORST_MISSES, type EvalPhrase, type EvalResult,
} from '../../src/conversation/intent-eval.js';
import { FakeLlm } from '../fakes.js';

const ctx = { now: Date.UTC(2026, 11, 3, 10, 0), timezone: 'Asia/Kolkata', clarificationPending: false };
const bank = [
  { id: 'pause' as IntentId, describe: 'pause', examples: ['pause the digests for a while'] },
  { id: 'question' as IntentId, describe: 'ask', examples: ['what did sharma say about the invoice'] },
];
const ph = (text: string, expect: IntentId, lang: EvalPhrase['lang'] = 'en', hard = false): EvalPhrase =>
  ({ text, expect, lang, script: 'latin', ...(hard ? { hard } : {}) });

describe('shortcutIntent', () => {
  it('maps shortcuts to the intent they carry out', () => {
    expect(shortcutIntent({ t: 'confirm' })).toBe('confirm');
    expect(shortcutIntent({ t: 'digest', sinceHours: 5 })).toBe('digest_now');
    expect(shortcutIntent({ t: 'items', numbers: [2], verb: { kind: 'done' } })).toBe('items_done');
    expect(shortcutIntent({ t: 'items', numbers: [2], verb: { kind: 'label', label: 'lead' } })).toBe('items_label');
    expect(shortcutIntent({ t: 'command', cmd: { type: 'set_digest', times: ['09:00'] } })).toBe('digest_times');
    expect(shortcutIntent({ t: 'command', cmd: { type: 'set_digest', maxLength: 'short' } })).toBe('digest_length');
    expect(shortcutIntent({ t: 'command', cmd: { type: 'forget_rule', id: 2 } })).toBe('forget_rule');
    expect(shortcutIntent({ t: 'persona', text: 'x' })).toBe('about_me');
    expect(shortcutIntent({ t: 'ack' })).toBeNull();
  });
});

describe('evaluatePhrases (FakeLlm)', () => {
  it('scores shortcut hits, confident matches and fall-throughs', async () => {
    const llm = new FakeLlm();
    const matcher = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: 'fake', bank });
    const results = await evaluatePhrases([
      ph('yes', 'confirm'),
      ph('pause the digests for a while', 'pause'),
      ph('what did sharma say about the invoice', 'pause'),
      ph('zebra crossing umbrella', 'question', 'te'),
    ], { matcher, shortcutCtx: ctx });

    expect(results.map((r) => [r.source, r.got, r.correct])).toEqual([
      ['shortcut', 'confirm', true],
      ['act', 'pause', true],
      ['act', 'question', false],
      ['none', results[3]!.got, false],
    ]);
    expect(results[1]!.score).toBeCloseTo(1, 5);
    expect(results[0]!.score).toBeNull();
    // The shortcut needs no embedding; the bank plus three phrases do.
    expect(llm.calls.filter((c) => c.kind === 'embed').map((c) => c.user)).not.toContain('yes');
  });

  it('reports a phrase as not understood when the model is down', async () => {
    const llm = new FakeLlm();
    llm.failNext(new Error('down'));
    const matcher = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: 'fake', bank });
    const [r] = await evaluatePhrases([ph('pause the digests for a while', 'pause')], { matcher, shortcutCtx: ctx });
    expect(r).toMatchObject({ source: 'none', got: null, score: null, correct: false });
  });
});

const res = (p: EvalPhrase, source: EvalResult['source'], got: IntentId | null, score: number | null, margin: number | null): EvalResult =>
  ({ phrase: p, source, got, score, margin, correct: source !== 'none' && got === p.expect });

describe('summarise / formatReport', () => {
  const results: EvalResult[] = [
    res(ph('yes', 'confirm'), 'shortcut', 'confirm', null, null),
    res(ph('hold digests', 'pause', 'hi'), 'act', 'pause', 0.9, 0.1),
    res(ph('who called the meeting', 'question', 'en', true), 'act', 'missed_calls', 0.88, 0.05),
    res(ph('digest band', 'pause', 'hi'), 'check', 'pause', 0.75, 0.01),
    res({ ...ph('డైజెస్ట్', 'pause', 'te'), script: 'native' }, 'none', 'resume', 0.5, 0.02),
  ];

  it('computes overall, rate, per-intent, per-language and hard-negative numbers', () => {
    const r = summarise(results);
    expect(r).toMatchObject({ total: 5, correct: 3, wrongActs: 1 });
    expect(r.accuracy).toBeCloseTo(0.6);
    expect(r.rates).toEqual({ shortcut: 0.2, act: 0.4, check: 0.2, none: 0.2 });
    expect(r.perIntent.find((x) => x.key === 'pause')).toMatchObject({ n: 3, correct: 2, act: 1, check: 1, none: 1 });
    expect(r.perIntent.map((x) => x.key)).toEqual(['pause', 'confirm', 'question']); // bank order
    expect(r.perLanguage.find((x) => x.key === 'hi')).toMatchObject({ n: 2, correct: 2 });
    expect(r.perLanguage.find((x) => x.key === 'te (native script)')).toMatchObject({ n: 1, correct: 0 });
    expect(r.hardNegatives).toMatchObject({ n: 1, correct: 0 });
    // Wrong confident actions first, then the rest by score.
    expect(r.worstMisses.map((m) => m.phrase.text)).toEqual(['who called the meeting', 'డైజెస్ట్']);
  });

  it('keeps at most WORST_MISSES misses', () => {
    const many = Array.from({ length: 30 }, (_, i) => res(ph(`m${i}`, 'pause'), 'none', 'resume', i / 100, 0));
    expect(summarise(many).worstMisses).toHaveLength(WORST_MISSES);
    expect(summarise(many).worstMisses[0]!.phrase.text).toBe('m29');
  });

  it('prints a readable report', () => {
    const out = formatReport(summarise(results), { embedModel: 'nomic-embed-text' });
    expect(out).toContain('nomic-embed-text');
    expect(out).toMatch(/Overall: 3 of 5 understood \(60%\)/);
    expect(out).toContain('Acted on the wrong thing: 1');
    expect(out).toContain('te (native script)');
    expect(out).toContain('who called the meeting');
    expect(out).toContain('missed_calls');
  });
});

describe('intent-phrases fixture', () => {
  const phrases = EvalPhrases.parse(JSON.parse(readFileSync(new URL('../fixtures/intent-phrases.json', import.meta.url), 'utf8')));

  it('has the planned size and mix', () => {
    expect(phrases.length).toBeGreaterThanOrEqual(230);
    expect(phrases.length).toBeLessThanOrEqual(320);
    const share = (f: (p: EvalPhrase) => boolean) => phrases.filter(f).length / phrases.length;
    expect(share((p) => p.lang === 'en')).toBeGreaterThan(0.5);
    expect(share((p) => p.lang === 'hi')).toBeGreaterThan(0.15);
    expect(share((p) => p.lang === 'te')).toBeGreaterThan(0.08);
    expect(share((p) => p.lang === 'ta')).toBeGreaterThan(0.08);
    for (const lang of ['te', 'ta', 'hi']) {
      expect(phrases.filter((p) => p.lang === lang && p.script === 'native').length).toBeGreaterThanOrEqual(4);
    }
    expect(phrases.filter((p) => p.script === 'native').length).toBeGreaterThanOrEqual(15);
    expect(phrases.filter((p) => p.expect === 'question' && !p.hard).length).toBeGreaterThanOrEqual(20);
    expect(phrases.filter((p) => p.hard).length).toBeGreaterThanOrEqual(15);
    // Questions with a time window in the owner's other languages must stay questions, not digests.
    const otherLangHard = phrases.filter((p) => p.hard && p.lang !== 'en' && p.expect === 'question');
    expect(otherLangHard.length).toBeGreaterThanOrEqual(20);
    for (const lang of ['hi', 'te', 'ta']) expect(otherLangHard.filter((p) => p.lang === lang).length, lang).toBeGreaterThanOrEqual(5);
    for (const id of INTENT_IDS) expect(phrases.some((p) => p.expect === id), id).toBe(true);
  });

  it('is held out: no phrase is in the bank and none repeats', () => {
    const bankKeys = new Set(INTENT_BANK.flatMap((b) => b.examples.map(evalKey)));
    const overlap = phrases.filter((p) => bankKeys.has(evalKey(p.text))).map((p) => p.text);
    expect(overlap).toEqual([]);
    const keys = phrases.map((p) => evalKey(p.text));
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it('is not a bank example with only filler words added or removed ("pls", "the", "my", …)', () => {
    const FILLER = new Set(['pls', 'please', 'plz', 'u', 'you', 'the', 'a', 'my', 'me', 'to', 'for', 'yaar', 'ji', 'now', 'just', 'can', 'r', 'are']);
    const core = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w && !FILLER.has(w)).join(' ');
    const bankCores = new Set(INTENT_BANK.flatMap((b) => b.examples.map(core)));
    expect(phrases.filter((p) => bankCores.has(core(p.text))).map((p) => p.text)).toEqual([]);
  });

  it('marks native-script phrases correctly', () => {
    for (const p of phrases) expect(/[ऀ-෿]/.test(p.text), p.text).toBe(p.script === 'native');
  });
});
