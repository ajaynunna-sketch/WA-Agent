# Understand Any Wording + No Vague Answers — Design & Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Commands, rules and settings are understood however the owner phrases them, including typos, casual wording and common Hinglish. When unsure, the assistant checks ("I think you want to … — is that right?"). It learns the owner's phrasings. Answers never just say "cannot be answered from the provided sources".

**Why (the owner's words):** "make it for all rules and commands. That is why I requested plain English, like NotebookLM." Exact-pattern shortcuts keep missing phrasings, and the 3B model on the 8 GB Mac guesses intent poorly.

**Approach (approved):** match by meaning. A bank of 20–40 example phrasings per intent is embedded once with the local embedding model (`EMBED_MODEL`, nomic-embed-text) and cached. Each owner message is embedded once and compared by cosine similarity with a k-NN vote. Parameters (numbers, times, phones, names) are extracted deterministically first, with an intent-specific small-LLM call only when needed. Confirmed and corrected phrasings are added to a per-deployment example store.

**Spec context:** `docs/superpowers/specs/2026-12-01-natural-conversation-design.md` (all of its constraints still hold).

## Global Constraints
- The only WhatsApp send is `sendToSelf`. No message content leaves the machine. All SQL goes in `src/db/repo.ts`. New migrations are appended only. Untrusted text is JSON-quoted in prompts. One undo entry per owner message. Plain-English replies.
- Order in `handleOwnerMessage`:
  1. pending clarification / confirmation;
  2. exact shortcuts (kept: instant, zero LLM);
  3. missed-call questions;
  4. **intent match (new)**;
  5. existing `understand` fallback.
- Thresholds (cosine, top-5 neighbours, votes weighted by similarity), configurable as constants:
  - **act** when the best intent's top similarity is ≥ 0.82 and it leads the runner-up intent by ≥ 0.04;
  - **check** ("I think you want to <description> — is that right?") when the best similarity is ≥ 0.70;
  - otherwise **fall through** to `understand`.
- A destructive intent (forget rule/example, mute, untrack, end trial, done on several items) never acts on an intent match alone. It goes through the existing confirmation (`stash`) path.
- The question intent ("asking about chats") is in the bank too. A confident question match goes straight to `answerQuestion` and skips `understand`, saving one LLM call.
- Learning: when the owner answers "yes" to a check, or corrects one ("no, I meant pause digests" → the correction is matched, and its intent is used), the original message text is stored as an example of the chosen intent (cap 500 learned examples; oldest dropped). It is embedded at insert time.
- Embeddings: computed with `llm.embed(texts, 'ask')`. Bank vectors are cached in the DB keyed by (embed model, sha1(text)), so a restart doesn't recompute them. If embedding fails (model down), skip intent matching: shortcuts and `understand` still run.
- No vague answers:
  - The answer prompt forbids "cannot be answered from the provided sources" and similar phrasings, and asks for what the sources do show.
  - In code, if the answer matches a vague pattern (cannot/can't/unable … (answer|determine|provide) … (sources|information)), or there are no sources, replace it with a helpful built reply:
    - what was searched (scope: client/chat names or "all your chats", and the time window);
    - the 3 closest messages (sender, chat, time, short excerpt), when any exist;
    - 2 rephrasing suggestions.

## Intents (bank ids → action)
`show_learned`, `forget_rule{n}`, `forget_example{n}`, `pause`, `resume`, `end_trial`, `list_groups`, `track_group{n, client, purpose}`, `untrack_group{n}`, `mute{target}`, `unmute{target}`, `tag{phone, name, label}`, `digest_times{times}`, `digest_length{short|medium|long}`, `digest_now{sinceHours?}`, `help`, `undo`, `confirm`, `cancel`, `items_done{numbers}`, `items_show{numbers}`, `items_label{numbers, label}`, `missed_calls{window}`, `teach_rule` (→ learnFeedback), `about_me` (→ mergePersona), `question` (→ answerQuestion).

## Tasks

### Task 1: Intent bank, embedding cache, matcher
**Files:** Create `src/conversation/intent-bank.ts` (data), `src/conversation/intents.ts` (matcher), migration 6 + repo functions. Test `tests/conversation/intents.test.ts`.
- `INTENT_BANK: { id: IntentId; describe: string; examples: string[] }[]`. 20–40 examples per intent: casual wording, missing words, common typos ("wat", "lerned", "pls", "u"), and 3–6 common Hinglish phrasings per frequent intent ("rules dikhao", "digest bhejo", "2 ho gaya", "kal ka digest", "band karo digest"). `describe` is the plain-English phrase used in "I think you want to <describe>".
- Migration 6: `intent_vectors(model TEXT, text_hash TEXT, vector BLOB, PRIMARY KEY(model, text_hash))` and `intent_examples(id INTEGER PRIMARY KEY, intent TEXT, text TEXT, created_at INTEGER)`. Repo: `getIntentVectors(db, model, hashes)`, `putIntentVectors(db, model, rows)`, `addIntentExample(db, intent, text, at)` (keeps the newest 500), `listIntentExamples(db)`.
- `createIntentMatcher(deps: { db, llm, embedModel }): { match(text): Promise<IntentMatch | null>; learn(intent, text): Promise<void> }`.
  - `IntentMatch = { intent: IntentId; score: number; margin: number; decision: 'act'|'check'|'none' }`.
  - Bank vectors are built lazily on first use, through the cache. On an embed failure, `match` returns null.
- Tests (with FakeLlm's deterministic word-hash embeddings, which is enough for the mechanics):
  - caching: the second matcher makes no embed calls for bank texts;
  - the k-NN vote picks the intent with the nearest examples;
  - threshold decisions;
  - a learned example changes the outcome;
  - an embed failure returns null;
  - the cap is 500.

### Task 2: Parameters + orchestrator integration + learning
**Files:** Create `src/conversation/intent-params.ts`; modify `src/conversation/handle.ts` and `src/llm/prompts.ts` (one tiny per-intent extraction prompt builder). Tests in `tests/conversation/intent-params.test.ts` and `handle.test.ts`.
- `toAction(intent, text, ctx): Promise<OwnerAction | {needs: string} | null>`. Deterministic extraction first, using the existing parsers (`parseWindow`, digest-time normaliser, phone digits, item numbers / ordinals, label words). For `track_group`, `tag`, `mute` and `teach_rule` text, a small LLM call with an intent-specific tiny schema runs only when the deterministic parse can't fill the required fields. If a required field is still missing, ask one plain question ("Which group number? Send \"list my groups\" to see them.").
- In `handle.ts`, step 4: `match` → `act` → `runAction` (destructive intents → existing stash confirmation). `check` → store a one-option clarification whose description is `describe`, reply `I think you want to <describe> — is that right?`. On "yes": run it and `learn(intent, originalText)`. On "no": reply "OK — what would you like me to do?" and the next message is handled normally. If that next message matches an intent with `act`, also `learn` the earlier text under it (correction learning).
- Tests: "what have learned" → show_learned (no understand call); "pls pause the digests" → pause; "band karo digest" → pause; "send digest at 9 and 7" → times 09:00/19:00; a check → "yes" → runs + learns; "no" → follow-up correction learns; forget rule via intent → confirmation required; an embed failure falls back to understand.

### Task 3: No vague answers
**Files:** modify `src/ask/answer.ts` and `src/llm/prompts.ts`. Tests in `tests/ask/answer.test.ts`.
- `NOT_FOUND_ANSWER` becomes a built helpful reply: `I looked through <scope> <window> and didn't find anything about "<question gist>".` + `Closest messages:` (up to 3 `• <sender> in <chat>, <when>: "<excerpt ≤80 chars>"`) when any exist + `Try: "…" or "…"` (suggestions built from the question: name a person or client, or widen the time window).
- The answer prompt instructs: never say "cannot be answered / not in the sources"; give what the sources show, then what's missing.
- Post-check: a vague LLM answer is replaced by the built reply (the Sources block is kept).
- Tests: no sources → built reply with scope and window; a vague model answer → replaced; a partial answer → kept.

### Task 4: Eval tool for the owner's Mac
**Files:** Create `tests/fixtures/intent-phrases.json` (~250 held-out phrasings with expected intent, NOT copied from the bank: typos, casual, Hinglish) and `scripts/eval-intents.ts` (`npm run eval:intents`). It uses the real config (`LLM_PROXY_URL` / `EMBED_MODEL`, in-memory db) and prints the accuracy per intent, the act/check/fallthrough rates and the worst misses. README section "Check how well it understands you". A unit test runs the script logic against FakeLlm to keep it compiling.
