// Meaning-based matching of the owner's message against a bank of example phrasings, using local
// embeddings and a top-k nearest-neighbour vote. Bank vectors are cached in the DB per embed model.
import { createHash } from 'node:crypto';
import type { Db } from '../db/schema.js';
import {
  INTENT_EXAMPLES_CAP, addIntentExample, getIntentVectors, listIntentExamples, putIntentVectors,
} from '../db/repo.js';
import type { LlmClient } from '../types.js';
import { INTENT_BANK, INTENT_IDS, type IntentBankEntry, type IntentId } from './intent-bank.js';

export type { IntentId } from './intent-bank.js';

/** Act straight away when the best intent's nearest example is at least this similar … */
export const ACT_MIN_SCORE = 0.82;
/** … and it beats every other intent's nearest example by at least this much. */
export const ACT_MIN_MARGIN = 0.04;
/** Ask "I think you want to … — is that right?" when the best similarity is at least this. */
export const CHECK_MIN_SCORE = 0.7;
/** Neighbours that vote. */
export const TOP_K = 5;
/** Learned examples kept (oldest dropped). */
export const LEARNED_CAP = INTENT_EXAMPLES_CAP;
/** Texts per embed call (the whole bank in a few calls, so a cold start finishes sooner). */
export const EMBED_BATCH = 256;
/** After an embed failure, skip matching (null at once) for this long rather than retrying every message. */
export const EMBED_RETRY_MS = 30_000;
/**
 * The owner's message is embedded within this long, or matching is skipped (a hung model falls through fast).
 * The bank must also be ready within this long: while it is still being built (first start after an update),
 * messages fall through and the build carries on.
 */
export const EMBED_QUERY_TIMEOUT_MS = 8_000;
/** Longer texts are not learned as examples (a pasted message is not a phrasing of a command). */
export const LEARN_MAX_CHARS = 200;

export type IntentDecision = 'act' | 'check' | 'none';

export interface IntentMatch {
  intent: IntentId;
  /** Highest cosine similarity among the winning intent's neighbours. */
  score: number;
  /** score minus the best similarity of any other intent (negative when another intent has a closer example). */
  margin: number;
  decision: IntentDecision;
}

export interface IntentMatcher {
  match(text: string): Promise<IntentMatch | null>;
  /** Builds the bank's vectors now (at startup), so the first message does not wait for it. Never rejects. */
  warm(): Promise<void>;
  /** Stores `text` as an example of `intent` (embedded now when possible; otherwise on next use). */
  learn(intent: IntentId, text: string): Promise<void>;
}

export interface IntentMatcherDeps {
  db: Db;
  llm: LlmClient;
  embedModel: string;
  /** Defaults to INTENT_BANK; tests inject small synthetic banks. */
  bank?: readonly IntentBankEntry[];
  now?: () => number;
  /** Defaults to EMBED_QUERY_TIMEOUT_MS. */
  queryTimeoutMs?: number;
}

interface Entry { intent: IntentId; vector: Float32Array }

const prep = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();
const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

function normalised(v: readonly number[]): Float32Array {
  const out = new Float32Array(v.length);
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
}

/** Cosine of two normalised vectors; -Infinity when their lengths differ (they cannot be compared). */
export function dot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -Infinity;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function decide(score: number, margin: number): IntentDecision {
  if (score >= ACT_MIN_SCORE && margin >= ACT_MIN_MARGIN) return 'act';
  if (score >= CHECK_MIN_SCORE) return 'check';
  return 'none';
}

class TimedOut extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export function createIntentMatcher(deps: IntentMatcherDeps): IntentMatcher {
  const { db, llm, embedModel } = deps;
  const bank = deps.bank ?? INTENT_BANK;
  const now = deps.now ?? Date.now;
  const queryTimeoutMs = deps.queryTimeoutMs ?? EMBED_QUERY_TIMEOUT_MS;
  const known = new Set<string>(bank.map((b) => b.id));
  // Memoised loads: concurrent first matches share one. A failed load is forgotten, so it is retried.
  let bankLoad: Promise<Entry[]> | null = null;
  let learnedLoad: Promise<Entry[]> | null = null;
  let downUntil = 0;

  /** Vectors for the given (prepared) texts: from the cache, embedding and caching any that are missing. Throws on embed failure. */
  async function vectorsFor(texts: readonly string[]): Promise<Map<string, Float32Array>> {
    const unique = [...new Set(texts)];
    const byHash = getIntentVectors(db, embedModel, unique.map(sha1));
    const out = new Map<string, Float32Array>();
    const missing: string[] = [];
    for (const t of unique) {
      const v = byHash.get(sha1(t));
      if (v) out.set(t, v);
      else missing.push(t);
    }
    for (let i = 0; i < missing.length; i += EMBED_BATCH) {
      const batch = missing.slice(i, i + EMBED_BATCH);
      const vecs = await llm.embed(batch, 'ask');
      if (vecs.length !== batch.length) throw new Error('embed returned the wrong number of vectors');
      const rows = batch.map((t, j) => ({ text: t, hash: sha1(t), vector: normalised(vecs[j]!) }));
      putIntentVectors(db, embedModel, rows);
      for (const r of rows) out.set(r.text, r.vector);
    }
    return out;
  }

  async function load(pairs: readonly { intent: IntentId; text: string }[]): Promise<Entry[]> {
    const vecs = await vectorsFor(pairs.map((p) => p.text));
    return pairs.map((p) => ({ intent: p.intent, vector: vecs.get(p.text)! }));
  }

  function memo(get: () => Promise<Entry[]> | null, set: (p: Promise<Entry[]> | null) => void, make: () => Promise<Entry[]>): Promise<Entry[]> {
    let p = get();
    if (!p) {
      p = make();
      set(p);
      const mine = p;
      p.catch(() => { if (get() === mine) set(null); });
    }
    return p;
  }

  async function entries(): Promise<Entry[]> {
    const b = memo(() => bankLoad, (p) => { bankLoad = p; }, () =>
      load(bank.flatMap((x) => x.examples.map((e) => ({ intent: x.id, text: prep(e) })))));
    const l = memo(() => learnedLoad, (p) => { learnedLoad = p; }, async () => {
      await b; // after the bank, so a cold start embeds in one sequence
      return load(listIntentExamples(db)
        .filter((r) => known.has(r.intent))
        .map((r) => ({ intent: r.intent as IntentId, text: prep(r.text) }))
        .filter((p) => p.text));
    });
    const [be, le] = await Promise.all([b, l]);
    return [...be, ...le];
  }

  return {
    async match(text) {
      const q = prep(text);
      if (!q || now() < downUntil) return null;
      let all: Entry[];
      try {
        all = await withTimeout(entries(), queryTimeoutMs);
      } catch (e) {
        // Still building the bank: this message falls through, the build carries on in the background.
        if (e instanceof TimedOut) return null;
        downUntil = now() + EMBED_RETRY_MS;
        return null;
      }
      let query: Float32Array;
      try {
        const [v] = await withTimeout(llm.embed([q], 'ask'), queryTimeoutMs);
        if (!v || v.length === 0) return null;
        query = normalised(v);
      } catch {
        downUntil = now() + EMBED_RETRY_MS;
        return null;
      }
      // A vector of another length (e.g. a stale cache row) cannot be compared: ignore it.
      all = all.filter((e) => e.vector.length === query.length);
      if (all.length === 0) return null;

      const scored = all.map((e) => ({ intent: e.intent, sim: dot(query, e.vector) }));
      const bestByIntent = new Map<IntentId, number>();
      for (const s of scored) bestByIntent.set(s.intent, Math.max(bestByIntent.get(s.intent) ?? -Infinity, s.sim));

      const top = [...scored].sort((a, b) => b.sim - a.sim).slice(0, TOP_K);
      const votes = new Map<IntentId, { vote: number; max: number }>();
      for (const s of top) {
        const cur = votes.get(s.intent) ?? { vote: 0, max: -Infinity };
        votes.set(s.intent, { vote: cur.vote + s.sim, max: Math.max(cur.max, s.sim) });
      }
      let winner: IntentId | null = null;
      let best = { vote: -Infinity, max: -Infinity };
      for (const [intent, v] of votes) {
        if (v.vote > best.vote || (v.vote === best.vote && v.max > best.max)) { winner = intent; best = v; }
      }
      if (!winner) return null;

      let runnerUp = -Infinity;
      for (const [intent, sim] of bestByIntent) if (intent !== winner) runnerUp = Math.max(runnerUp, sim);
      const score = best.max;
      const margin = runnerUp === -Infinity ? score : score - runnerUp;
      return { intent: winner, score, margin, decision: decide(score, margin) };
    },

    async warm() {
      try { await entries(); } catch { /* model down: the next match retries */ }
    },

    async learn(intent, text) {
      const t = text.trim();
      if (!t || t.length > LEARN_MAX_CHARS || !(INTENT_IDS as readonly string[]).includes(intent)) return;
      addIntentExample(db, intent, t, now());
      if (now() >= downUntil) {
        try {
          await vectorsFor([prep(t)]);
        } catch {
          // Model down: the example is stored and gets embedded the next time the matcher loads it.
          downUntil = now() + EMBED_RETRY_MS;
        }
      }
      learnedLoad = null;
    },
  };
}
