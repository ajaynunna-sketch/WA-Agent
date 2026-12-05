import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openDb } from '../../src/db/schema.js';
import { addIntentExample, getIntentVectors, listIntentExamples, putIntentVectors } from '../../src/db/repo.js';
import { INTENT_BANK, INTENT_IDS, MULTILINGUAL_EXAMPLES, type IntentId } from '../../src/conversation/intent-bank.js';
import {
  ACT_MIN_SCORE, ACT_MIN_MARGIN, CHECK_MIN_SCORE, EMBED_BATCH, EMBED_RETRY_MS, LEARNED_CAP, TOP_K, createIntentMatcher, dot, LEARN_MAX_CHARS,
} from '../../src/conversation/intents.js';
import { FakeLlm, fakeEmbedding } from '../fakes.js';
import type { LlmClient, Priority } from '../../src/types.js';

type Bank = { id: IntentId; describe: string; examples: string[] }[];
const MODEL = 'test-embed';

/** Embeds the texts in `vecs` as given (normalised by the matcher), anything else with the word-hash fake. */
class VecLlm implements LlmClient {
  embedCalls: string[][] = [];
  fail = false;
  constructor(private vecs: Record<string, number[]>) {}
  async json<T>(): Promise<T> { throw new Error('no json'); }
  async text(): Promise<string> { throw new Error('no text'); }
  async embed(texts: string[], _p: Priority): Promise<number[][]> {
    this.embedCalls.push(texts);
    if (this.fail) throw new Error('model down');
    return texts.map((t) => this.vecs[t] ?? fakeEmbedding(t));
  }
}

/** A unit vector with cosine `c` to [1,0,0], rotated into axis `axis` (1 or 2) so examples differ. */
const at = (c: number, axis: 1 | 2 = 1): number[] => {
  const v = [c, 0, 0];
  v[axis] = Math.sqrt(1 - c * c);
  return v;
};
const Q = [1, 0, 0];

describe('intent repo', () => {
  it('stores and reads Float32 vectors by (model, hash)', () => {
    const db = openDb(':memory:');
    putIntentVectors(db, MODEL, [{ hash: 'h1', vector: new Float32Array([0.5, 0.25]) }]);
    const got = getIntentVectors(db, MODEL, ['h1', 'h2']);
    expect([...got.get('h1')!]).toEqual([0.5, 0.25]);
    expect(got.has('h2')).toBe(false);
    expect(getIntentVectors(db, 'other-model', ['h1']).size).toBe(0);
  });

  it('keeps only the newest 500 learned examples', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 505; i++) addIntentExample(db, 'pause', `ex ${i}`, 1000 + i);
    const rows = listIntentExamples(db);
    expect(rows).toHaveLength(500);
    expect(rows.map((r) => r.text)).not.toContain('ex 4');
    expect(rows.map((r) => r.text)).toContain('ex 5');
    expect(rows.map((r) => r.text)).toContain('ex 504');
    expect(LEARNED_CAP).toBe(500);
  });

  it('refreshes created_at instead of duplicating the same (intent, text)', () => {
    const db = openDb(':memory:');
    const id1 = addIntentExample(db, 'pause', 'hold it', 1);
    addIntentExample(db, 'help', 'hold it', 2);
    const id2 = addIntentExample(db, 'pause', 'hold it', 3);
    expect(id2).toBe(id1);
    const rows = listIntentExamples(db);
    expect(rows.map((r) => [r.intent, r.text, r.createdAt])).toEqual([['help', 'hold it', 2], ['pause', 'hold it', 3]]);
  });
});

describe('intent bank', () => {
  it('covers exactly the intent ids, with 20–40 distinct examples and a description each', () => {
    expect(INTENT_BANK.map((b) => b.id).sort()).toEqual([...INTENT_IDS].sort());
    expect(INTENT_IDS).toHaveLength(27);
    const seen = new Map<string, IntentId>();
    for (const b of INTENT_BANK) {
      expect(b.describe.trim().length, b.id).toBeGreaterThan(0);
      expect(b.examples.length, b.id).toBeGreaterThanOrEqual(20);
      expect(b.examples.length, b.id).toBeLessThanOrEqual(40);
      for (const e of b.examples) {
        const k = e.toLowerCase().replace(/\s+/g, ' ').trim();
        expect(seen.get(k), `"${e}" in ${b.id} and ${seen.get(k)}`).toBeUndefined();
        seen.set(k, b.id);
      }
    }
  });
});

describe('multilingual examples', () => {
  const FREQUENT: IntentId[] = [
    'show_learned', 'pause', 'resume', 'digest_now', 'items_done', 'items_show', 'help', 'undo',
    'confirm', 'cancel', 'missed_calls', 'question',
  ];
  it('covers Telugu, Tamil and Hindi for each frequent intent, with native script too', () => {
    for (const id of FREQUENT) {
      const mine = MULTILINGUAL_EXAMPLES.filter((e) => e.intent === id);
      for (const lang of ['te', 'ta', 'hi'] as const) {
        expect(mine.some((e) => e.lang === lang && e.script === 'latin'), `${id} ${lang} latin`).toBe(true);
      }
      expect(mine.some((e) => e.script === 'native'), `${id} native`).toBe(true);
    }
  });
  it('is part of the bank', () => {
    for (const e of MULTILINGUAL_EXAMPLES) {
      expect(INTENT_BANK.find((b) => b.id === e.intent)!.examples, e.text).toContain(e.text);
    }
  });
  it('native-script examples are written in their script', () => {
    const SCRIPT = { te: /\p{Script=Telugu}/u, ta: /\p{Script=Tamil}/u, hi: /\p{Script=Devanagari}/u };
    for (const e of MULTILINGUAL_EXAMPLES.filter((x) => x.script === 'native')) expect(SCRIPT[e.lang].test(e.text), e.text).toBe(true);
  });
  it('digest_now knows today/yesterday words', () => {
    const texts = MULTILINGUAL_EXAMPLES.filter((e) => e.intent === 'digest_now').map((e) => e.text).join(' ');
    for (const w of ['ivvala', 'ninna', 'inniku', 'nethu', 'aaj', 'kal']) expect(texts).toMatch(new RegExp(`\\b${w}\\b`));
  });
});

describe('createIntentMatcher', () => {
  const bank: Bank = [
    { id: 'pause', describe: 'pause your digests', examples: ['pause the digests', 'stop sending digests for now', 'hold digests'] },
    { id: 'help', describe: 'see what I can do', examples: ['what can you do', 'show me the commands', 'how do i use you'] },
    { id: 'undo', describe: 'undo the last change', examples: ['undo that', 'take that back', 'revert last change'] },
  ];

  it('caches bank vectors: a second matcher on the same DB embeds only the query', async () => {
    const db = openDb(':memory:');
    const llm1 = new FakeLlm();
    await createIntentMatcher({ db, llm: llm1, embedModel: MODEL, bank }).match('pause the digests');
    const embedded1 = llm1.calls.filter((c) => c.kind === 'embed').flatMap((c) => c.user.split('\n'));
    expect(embedded1).toContain('stop sending digests for now');
    expect(llm1.calls.every((c) => c.priority === 'ask')).toBe(true);

    const llm2 = new FakeLlm();
    const m = await createIntentMatcher({ db, llm: llm2, embedModel: MODEL, bank }).match('pause the digests');
    const embeds2 = llm2.calls.filter((c) => c.kind === 'embed');
    expect(embeds2).toHaveLength(1);
    expect(embeds2[0]!.user).toBe('pause the digests');
    expect(m?.intent).toBe('pause');
    expect(m?.score).toBeCloseTo(1, 5);
    expect(m?.decision).toBe('act');
  });

  it('embeds the bank in batches of at most 256 texts, once per matcher', async () => {
    const db = openDb(':memory:');
    const big: Bank = [{ id: 'help', describe: 'help', examples: Array.from({ length: 600 }, (_, i) => `help phrase ${i}`) }];
    const llm = new FakeLlm();
    const matcher = createIntentMatcher({ db, llm, embedModel: MODEL, bank: big });
    await matcher.match('help phrase 1');
    await matcher.match('help phrase 2');
    const sizes = llm.calls.filter((c) => c.kind === 'embed').map((c) => c.user.split('\n').length);
    expect(EMBED_BATCH).toBe(256);
    expect(Math.max(...sizes)).toBe(256);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(600 + 2);
  });

  it('the k-NN vote picks the intent with the most near neighbours, weighted by similarity', async () => {
    // help has one very close example; undo has three fairly close ones: undo wins the vote (2.55 > 0.95).
    const bank2: Bank = [
      { id: 'help', describe: 'help', examples: ['h1', 'h2'] },
      { id: 'undo', describe: 'undo', examples: ['u1', 'u2', 'u3'] },
    ];
    const llm = new VecLlm({ q: Q, h1: at(0.95), h2: at(0.1, 2), u1: at(0.86), u2: at(0.85, 2), u3: at(0.84) });
    const m = await createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: MODEL, bank: bank2 }).match('q');
    expect(TOP_K).toBe(5);
    expect(m?.intent).toBe('undo');
    expect(m?.score).toBeCloseTo(0.86, 5);
    expect(m?.margin).toBeCloseTo(0.86 - 0.95, 5);
    expect(m?.decision).toBe('check'); // leads nobody, so never acts
  });

  it('only the top 5 neighbours vote', async () => {
    // pause has 6 weak examples, help 5 slightly stronger: the top 5 are all help.
    const bank3: Bank = [
      { id: 'pause', describe: 'pause', examples: ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'] },
      { id: 'help', describe: 'help', examples: ['h1', 'h2', 'h3', 'h4', 'h5'] },
    ];
    const vecs: Record<string, number[]> = { q: Q };
    for (let i = 1; i <= 6; i++) vecs[`p${i}`] = at(0.5);
    for (let i = 1; i <= 5; i++) vecs[`h${i}`] = at(0.55);
    const m = await createIntentMatcher({ db: openDb(':memory:'), llm: new VecLlm(vecs), embedModel: MODEL, bank: bank3 }).match('q');
    expect(m?.intent).toBe('help');
  });

  describe('threshold decisions', () => {
    const two: Bank = [
      { id: 'pause', describe: 'pause', examples: ['a'] },
      { id: 'end_trial', describe: 'end trial', examples: ['b'] },
    ];
    const run = async (a: number, b: number) =>
      createIntentMatcher({ db: openDb(':memory:'), llm: new VecLlm({ q: Q, a: at(a), b: at(b, 2) }), embedModel: MODEL, bank: two }).match('q');

    it('exports the thresholds', () => {
      expect([ACT_MIN_SCORE, ACT_MIN_MARGIN, CHECK_MIN_SCORE]).toEqual([0.82, 0.04, 0.7]);
    });
    it('acts when the score is ≥ 0.82 and it leads the runner-up by ≥ 0.04', async () => {
      const m = await run(0.9, 0.85);
      expect(m).toMatchObject({ intent: 'pause', decision: 'act' });
      expect(m!.margin).toBeCloseTo(0.05, 5);
    });
    it('checks when the lead is under 0.04', async () => {
      expect(await run(0.9, 0.88)).toMatchObject({ intent: 'pause', decision: 'check' });
    });
    it('checks when 0.70 ≤ score < 0.82', async () => {
      expect(await run(0.75, 0.1)).toMatchObject({ intent: 'pause', decision: 'check' });
    });
    it('falls through below 0.70', async () => {
      expect(await run(0.65, 0.1)).toMatchObject({ intent: 'pause', decision: 'none' });
    });
  });

  it('a learned example changes the outcome, and survives a restart without re-embedding', async () => {
    const db = openDb(':memory:');
    const two: Bank = [
      { id: 'pause', describe: 'pause', examples: ['a'] },
      { id: 'end_trial', describe: 'end trial', examples: ['b'] },
    ];
    const llm = new VecLlm({ q: Q, a: at(0.3), b: at(0.75, 2) });
    const matcher = createIntentMatcher({ db, llm, embedModel: MODEL, bank: two });
    expect(await matcher.match('q')).toMatchObject({ intent: 'end_trial', decision: 'check' });

    await matcher.learn('pause', 'q');
    expect(listIntentExamples(db).map((r) => [r.intent, r.text])).toEqual([['pause', 'q']]);
    const after = await matcher.match('q');
    expect(after).toMatchObject({ intent: 'pause', decision: 'act' });
    expect(after!.score).toBeCloseTo(1, 5);

    const llm2 = new VecLlm({ q: Q });
    const again = await createIntentMatcher({ db, llm: llm2, embedModel: MODEL, bank: two }).match('q');
    expect(again).toMatchObject({ intent: 'pause', decision: 'act' });
    expect(llm2.embedCalls).toEqual([['q']]);
  });

  it('ignores learned examples whose intent is not in the bank', async () => {
    const db = openDb(':memory:');
    addIntentExample(db, 'no_such_intent', 'q', 1);
    const llm = new VecLlm({ q: Q, a: at(0.3) });
    const m = await createIntentMatcher({ db, llm, embedModel: MODEL, bank: [{ id: 'pause', describe: 'pause', examples: ['a'] }] }).match('q');
    expect(m?.intent).toBe('pause');
  });

  it('returns null when embedding fails, and recovers once the model is back', async () => {
    const db = openDb(':memory:');
    const llm = new VecLlm({ q: Q, a: at(0.9) });
    let t = 1_000_000;
    const matcher = createIntentMatcher({ db, llm, embedModel: MODEL, bank: [{ id: 'pause', describe: 'pause', examples: ['a'] }], now: () => t });
    llm.fail = true;
    expect(await matcher.match('q')).toBeNull();
    llm.fail = false;
    // Within the back-off window: null at once, no embed attempt.
    const calls = llm.embedCalls.length;
    t += EMBED_RETRY_MS - 1;
    expect(await matcher.match('q')).toBeNull();
    expect(llm.embedCalls.length).toBe(calls);
    t += 1;
    expect(await matcher.match('q')).toMatchObject({ intent: 'pause', decision: 'act' });
    expect(EMBED_RETRY_MS).toBe(30_000);
  });

  it('returns null when only the query embedding fails', async () => {
    const db = openDb(':memory:');
    const llm = new FakeLlm();
    const matcher = createIntentMatcher({ db, llm, embedModel: MODEL, bank });
    await matcher.match('pause the digests');
    llm.failNext(new Error('model down'));
    expect(await matcher.match('pause the digests')).toBeNull();
  });

  it('returns null for empty text', async () => {
    const llm = new FakeLlm();
    expect(await createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: MODEL, bank }).match('  ')).toBeNull();
    expect(llm.calls).toHaveLength(0);
  });

  it('learning keeps at most 500 examples', async () => {
    const db = openDb(':memory:');
    const matcher = createIntentMatcher({ db, llm: new FakeLlm(), embedModel: MODEL, bank });
    for (let i = 0; i < 502; i++) await matcher.learn('help', `learned ${i}`);
    expect(listIntentExamples(db)).toHaveLength(500);
  });

  it('a failed embed while learning still stores the example (embedded later)', async () => {
    const db = openDb(':memory:');
    const llm = new VecLlm({ q: Q, a: at(0.3) });
    let t = 0;
    const matcher = createIntentMatcher({ db, llm, embedModel: MODEL, bank: [{ id: 'pause', describe: 'pause', examples: ['a'] }, { id: 'help', describe: 'help', examples: ['b'] }], now: () => t });
    llm.fail = true;
    await matcher.learn('help', 'q');
    llm.fail = false;
    t += EMBED_RETRY_MS;
    expect(await matcher.match('q')).toMatchObject({ intent: 'help', decision: 'act' });
  });

  it('concurrent first matches share one bank load', async () => {
    const llm = new FakeLlm();
    const matcher = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: MODEL, bank });
    await Promise.all([matcher.match('pause the digests'), matcher.match('undo that'), matcher.match('help')]);
    const bankTexts = llm.calls.filter((c) => c.kind === 'embed').flatMap((c) => c.user.split('\n'))
      .filter((t) => t === 'stop sending digests for now');
    expect(bankTexts).toHaveLength(1);
  });

  it('ignores a cached vector whose length differs from the query', async () => {
    const db = openDb(':memory:');
    const sha1 = (t: string) => createHash('sha1').update(t).digest('hex');
    putIntentVectors(db, MODEL, [{ hash: sha1('a'), vector: new Float32Array([1, 0]) }]);
    const llm = new VecLlm({ q: Q, a: Q, b: at(0.75, 2) });
    const two: Bank = [
      { id: 'pause', describe: 'pause', examples: ['a'] },
      { id: 'end_trial', describe: 'end trial', examples: ['b'] },
    ];
    const m = await createIntentMatcher({ db, llm, embedModel: MODEL, bank: two }).match('q');
    expect(m).toMatchObject({ intent: 'end_trial', decision: 'check' });
  });
});

describe('dot', () => {
  it('multiplies equal-length vectors and returns -Infinity for mismatched lengths', () => {
    expect(dot(new Float32Array([1, 0]), new Float32Array([0.5, 0.5]))).toBeCloseTo(0.5);
    expect(dot(new Float32Array([1, 0, 0]), new Float32Array([1, 0]))).toBe(-Infinity);
    expect(dot(new Float32Array([1]), new Float32Array([1, 0, 0]))).toBe(-Infinity);
  });
});

describe('matcher limits', () => {
  it('does not learn texts longer than 200 characters', async () => {
    const db = openDb(':memory:');
    const m = createIntentMatcher({ db, llm: new FakeLlm(), embedModel: MODEL, bank: [{ id: 'pause', describe: 'p', examples: ['pause'] }] });
    expect(LEARN_MAX_CHARS).toBe(200);
    await m.learn('pause', 'x'.repeat(201));
    expect(listIntentExamples(db)).toHaveLength(0);
    await m.learn('pause', 'y'.repeat(200));
    expect(listIntentExamples(db)).toHaveLength(1);
  });

  it('a hung query embed gives up after the timeout and returns null', async () => {
    const db = openDb(':memory:');
    let hang = false;
    const llm: LlmClient = {
      async json<T>(): Promise<T> { throw new Error('no json'); },
      async text(): Promise<string> { throw new Error('no text'); },
      embed: (texts: string[]) => (hang ? new Promise<number[][]>(() => {}) : Promise.resolve(texts.map(fakeEmbedding))),
    };
    const m = createIntentMatcher({ db, llm, embedModel: MODEL, bank: [{ id: 'pause', describe: 'p', examples: ['pause'] }], queryTimeoutMs: 20 });
    expect(await m.match('pause')).not.toBeNull();
    hang = true;
    const t0 = Date.now();
    expect(await m.match('pause it')).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('bank warm-up', () => {
  /** Bank embeds wait until released; query embeds (one text) answer at once. */
  function slowBankLlm() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const calls: string[][] = [];
    const llm: LlmClient = {
      async json<T>(): Promise<T> { throw new Error('no json'); },
      async text(): Promise<string> { throw new Error('no text'); },
      async embed(texts: string[]) {
        calls.push(texts);
        if (texts.length > 1) await gate;
        return texts.map(fakeEmbedding);
      },
    };
    return { llm, calls, release };
  }
  const bank2: Bank = [
    { id: 'pause', describe: 'p', examples: ['pause the digests', 'hold digests'] },
    { id: 'help', describe: 'h', examples: ['what can you do', 'show me the commands'] },
  ];

  it('a match before the bank is ready returns null quickly; the build carries on and a later match works', async () => {
    const { llm, calls, release } = slowBankLlm();
    const m = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: MODEL, bank: bank2, queryTimeoutMs: 30 });
    const t0 = Date.now();
    expect(await m.match('pause the digests')).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(calls).toHaveLength(1); // the bank build, started once
    release();
    // Not treated as a model failure: no back-off, the next message matches.
    expect(await m.match('pause the digests')).toMatchObject({ intent: 'pause', decision: 'act' });
    expect(calls.filter((c) => c.length > 1)).toHaveLength(1);
  });

  it('warm() builds the bank without a message, and swallows failures', async () => {
    const llm = new FakeLlm();
    const m = createIntentMatcher({ db: openDb(':memory:'), llm, embedModel: MODEL, bank: bank2 });
    await m.warm();
    expect(llm.calls.filter((c) => c.kind === 'embed').flatMap((c) => c.user.split('\n'))).toContain('hold digests');
    const before = llm.calls.length;
    await m.match('pause the digests');
    expect(llm.calls.length - before).toBe(1); // only the query

    const down = new FakeLlm();
    down.failNext(new Error('model down'));
    await expect(createIntentMatcher({ db: openDb(':memory:'), llm: down, embedModel: MODEL, bank: bank2 }).warm()).resolves.toBeUndefined();
  });
});
