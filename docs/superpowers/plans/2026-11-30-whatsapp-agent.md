# Private WhatsApp Assistant Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-person, self-hosted WhatsApp assistant. It tracks open business items across one-to-one chats and up to 15 client groups, sends scheduled digests to the owner's self-chat, answers questions with citations, and learns from corrections. All of it runs against a local Ollama.

**Architecture:** One Node/TypeScript container per person. It links to WhatsApp via Baileys, stores everything in its own SQLite file (with sqlite-vec for embeddings) and reads/writes its own `profile.yaml`. All agents call one shared `llm-proxy` container, which queues requests by priority and is the only thing that can reach Ollama. Business logic depends on two small ports, `WaPort` and `LlmClient`, so everything except the Baileys adapter is tested with fakes.

**Tech Stack:** Node 20, TypeScript (ESM, strict), vitest, `@whiskeysockets/baileys` (pin an exact 6.7.x), `better-sqlite3` + `sqlite-vec`, `zod`, `yaml`, `node-cron`, `pino`, `qrcode-terminal`, Ollama HTTP API (`/api/chat`, `/api/embed`), Docker Compose.

**Spec:** `docs/superpowers/specs/2026-11-30-whatsapp-agent-design.md`

## Global Constraints

- The only outbound WhatsApp send is to the owner's own self-chat (`WaPort.sendToSelf`). No code path may send to any other JID. `WaPort` exposes no general `send`.
- No message content leaves the server: no cloud LLM, no telemetry, no external embedding API. Ollama is reachable only through `llm-proxy` on an internal Docker network. Neither container publishes a port.
- One deployment = one person: own container, own volume (`/data`: `auth/`, `agent.db`, `profile.yaml`). No shared DB.
- Tracked groups: max **15** per person. Groups are identified by **JID**, never by name.
- History backfill: store + embed everything synced. Classify only the last **14 days** (`CLASSIFY_BACKFILL_DAYS`, default 14).
- Group batch window: **2 minutes** (`GROUP_BATCH_MS`, default 120000).
- Pending confirmation timeout: **10 minutes**.
- LLM priority order: `ask` (0) > `digest` (1) > `classify` (2) > `backfill` (3).
- Models (env): `LLM_MODEL_LARGE` default `qwen2.5:7b-instruct-q4_K_M`, `LLM_MODEL_SMALL` default `qwen2.5:3b-instruct-q4_K_M`, `EMBED_MODEL` default `nomic-embed-text` (768 dims).
- Item kinds: `request | lead | expected_reply`. Statuses: `open | closed | stale`. `closed_by`: `owner_reply | team_reply | command | auto_expire`.
- Contact labels: `client | lead | vip | team | family | muted | other`.
- Trial mode is on by default. Every trial digest starts with `🧪 Trial digest`.
- Every factual answer cites its sources (chat name, sender, date; a `https://wa.me/<digits>` link for individual chats only), or says it found nothing.
- Media is never downloaded. Only type, caption, sender and time are stored.

## Review Focus

1. **Self-echo loop:** the agent's own messages in the self-chat (digests, answers, confirmations) must never be treated as owner input. → Task 11 test `ignores messages the agent sent itself`.
2. **Ollama down or slow:** incoming messages must still be stored. Classification is marked pending and retried, and nothing is lost. → Task 6 test `stores message and marks pending when LLM fails`, with retry.
3. **Malformed model JSON:** retry once, then log and skip. Never crash the ingest loop. → Task 3 test `retries once on invalid JSON then throws LlmFormatError`, and Task 6 handles `LlmFormatError` as pending.
4. **Long digests:** WhatsApp messages over ~4000 chars get cut off or fail. Digests are split at section/line boundaries into chunks ≤ 3500 chars. → Task 8 test `splits digest into chunks under 3500 chars at line boundaries`.
5. **Group renamed:** tracking survives a group rename because it's keyed by JID. The display name updates. → Task 6 test `group rename keeps tracked flag and client mapping`.

---

## File Structure

```
whatsapp-agent/
  package.json  tsconfig.json  vitest.config.ts  .gitignore  README.md
  src/
    config.ts                 env → typed Config
    types.ts                  NormalizedMessage, Item, Priority, ports (WaPort, LlmClient)
    db/schema.ts              migrations
    db/repo.ts                all SQL; typed functions
    profile/profile.ts        zod schema, load/save, mutations
    profile/context.ts        renders profile into prompt context
    llm/client.ts             HTTP LlmClient (→ llm-proxy) with zod validation
    llm/prompts.ts            all prompt templates
    ingest/normalize.ts       Baileys WAMessage → NormalizedMessage
    ingest/prefilter.ts       cheap skip rules
    ingest/batcher.ts         per-group 2-min batching
    ingest/pipeline.ts        store → embed → route to classifier; deletes/edits; retry
    items/classify.ts         LLM classification → items/expectations
    items/close.ts            owner/team reply closing, expectation matching, stale expiry
    search/search.ts          vector + filters
    ask/answer.ts             question → cited answer
    digest/build.ts           sections + split
    digest/scheduler.ts       cron per profile times
    commands/commands.ts      intent parse → Command; execute; pending/undo
    onboarding/interview.ts   first-run Q&A → profile
    wa/baileys.ts             WaPort implementation (only file importing Baileys)
    wa/router.ts              self-chat routing: onboarding / command / question
    app.ts                    wiring
    main.ts                   entrypoint
  llm-proxy/src/server.ts     priority queue → Ollama
  tests/fakes.ts              FakeLlm, FakeWa, makeMsg()
  tests/**.test.ts
  deployments/_template/      .env.example, profile.yaml
  docker/Dockerfile  docker/Dockerfile.proxy  docker-compose.yml
  scripts/new-person.sh
```

## Shared Types (defined in Task 1, `src/types.ts`)

```ts
export type Priority = 'ask' | 'digest' | 'classify' | 'backfill';
export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker' | null;
export interface NormalizedMessage {
  id: string; chatId: string; chatType: 'individual' | 'group'; chatName: string | null;
  senderJid: string; senderName: string | null; fromMe: boolean; ts: number; // unix ms
  text: string | null; mediaType: MediaType; mediaCaption: string | null;
  quotedId: string | null; mentionsOwner: boolean; isHistory: boolean;
}
export type ItemKind = 'request' | 'lead' | 'expected_reply';
export interface Item { id: number; chatId: string; sourceMessageId: string; kind: ItemKind;
  summary: string; status: 'open' | 'closed' | 'stale'; openedAt: number; closedAt: number | null;
  closedBy: 'owner_reply' | 'team_reply' | 'command' | 'auto_expire' | null; }
export interface LlmClient {
  json<T>(o: { system: string; user: string; schema: import('zod').ZodType<T>; priority: Priority; size: 'small' | 'large' }): Promise<T>;
  text(o: { system: string; user: string; priority: Priority; size: 'small' | 'large' }): Promise<string>;
  embed(texts: string[], priority: Priority): Promise<number[][]>;
}
export interface WaPort {
  ownJid: string;
  sendToSelf(text: string): Promise<string>;            // returns sent message id
  listGroups(): Promise<{ id: string; name: string }[]>;
}
```

---

### Task 1: Project scaffold, config, DB schema and repo

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore` (ignore `node_modules`, `dist`, `deployments/*/` except `_template`, `*.db`, `auth/`)
- Create: `src/types.ts` (exactly as in Shared Types), `src/config.ts`, `src/db/schema.ts`, `src/db/repo.ts`
- Test: `tests/db/repo.test.ts`

**Interfaces:**
- Produces: `loadConfig(env = process.env): Config` with fields `dataDir, timezone, llmProxyUrl, modelLarge, modelSmall, embedModel, backfillDays, groupBatchMs`.
- Produces: `openDb(path: string): Db`, where `Db` is the better-sqlite3 handle with sqlite-vec loaded and migrations applied. Tables are as in spec §7.1, plus `messages.classify_status TEXT CHECK IN ('none','pending','done','skipped')`, `chats.tracked INTEGER`, `chats.client TEXT`, `chats.purpose TEXT`, `chats.label TEXT`, `sent_by_agent(message_id PRIMARY KEY)`, `pending_actions(id, created_at, payload_json)`, `undo_log(id, created_at, payload_json)`, and `vec_messages` virtual table `vec0(embedding float[768])` keyed by message rowid.
- Produces (`src/db/repo.ts`): `upsertMessage(db, m: NormalizedMessage): boolean` (false if the id already exists), `getMessage`, `updateMessageText(db, id, text)`, `deleteMessage(db, id)` (also removes the vector and any item whose `source_message_id` = id), `setClassifyStatus(db, id, s)`, `listPendingClassification(db, limit)`, `upsertChat(db, {id, type, name})` (keeps tracked/client/purpose/label on rename), `setChatTracking(db, id, tracked, client?, purpose?)`, `getChat`, `listChats`, `insertEmbedding(db, messageId, vec)`, `insertItem(db, Omit<Item,'id'|'closedAt'|'closedBy'|'status'>): number`, `listItems(db, {status?, chatIds?, kind?, since?})`, `closeItem(db, id, closedBy, at)`, `insertExpectation`, `listOpenExpectations(db, chatId)`, `closeExpectation`, `recordSentByAgent(db, id)`, `isSentByAgent(db, id)`, `insertDigest`, `lastDigest(db)`.

- [ ] **Step 1:** `npm init`, then install the deps from Tech Stack plus `typescript tsx vitest @types/better-sqlite3 @types/node`. Set `"type": "module"` and scripts `build`, `test`, `dev` (`tsx src/main.ts`).
- [ ] **Step 2: Write failing tests** in `tests/db/repo.test.ts`, each using `openDb(':memory:')`:
  - `upsertMessage is idempotent by id`: second insert returns `false`, row count is 1.
  - `deleteMessage removes vector and derived item`: after insert + embedding + item, `deleteMessage` leaves 0 messages, 0 vectors, 0 items.
  - `upsertChat on rename keeps tracking`: track a chat with client `Sharma Traders` and purpose `seo`, upsert with a new name; `getChat` shows the new name, `tracked=1`, the same client/purpose.
  - `loadConfig defaults`: `backfillDays===14`, `groupBatchMs===120000`, `embedModel==='nomic-embed-text'`.
- [ ] **Step 3:** Run `npx vitest run tests/db` → FAIL (modules missing).
- [ ] **Step 4:** Implement `types.ts`, `config.ts`, `schema.ts` (migrations keyed by `PRAGMA user_version`), `repo.ts`. Load sqlite-vec with `sqliteVec.load(db)`.
- [ ] **Step 5:** Run `npx vitest run tests/db` → PASS. Run `npx tsc --noEmit` → no errors.
- [ ] **Step 6:** Commit `feat: scaffold, config and sqlite store`.

### Task 2: Profile schema and prompt context

**Files:**
- Create: `src/profile/profile.ts`, `src/profile/context.ts`, `deployments/_template/profile.yaml`
- Test: `tests/profile/profile.test.ts`

**Interfaces:**
- Produces: `Profile` (zod-inferred) with the fields `onboarding: 'pending'|'done'`, `trial: boolean`, `paused: boolean`, `timezone: string`, `about: string`, `people: {name, phone, label, notes?}[]`, `trackedGroups: {jid: string, name: string, client: string, purpose: string}[]` (max 15), `definitions: {lead, urgent, ignore: string}`, `muted: string[]` (JIDs), `digest: {times: string[] /* "HH:mm" */, maxLength: 'short'|'medium'|'long', tone: string}`, `staleAfterDays: number` (default 7), `rules: {id: number, text: string, createdAt: string}[]`, `examples: {id: number, excerpt: string, label: string, createdAt: string}[]`.
- Produces: `loadProfile(path): Profile` (creates the default `{onboarding:'pending', trial:true, …}` if missing), `saveProfile(path, p)` (atomic write: tmp + rename), `addRule(p, text): Profile`, `addExample(p, excerpt, label)`, `removeRule(p, id)`, `trackGroup(p, g)` (throws `TrackLimitError` at 16), `untrackGroup(p, jid)`, `labelFor(p, jidOrPhone): {name, label} | null` (phone match on digits only).
- Produces: `renderProfileContext(p: Profile, opts: {forText?: string, maxExamples?: number /* default 8 */}): string`, containing about, definitions, people, tracked groups, all rules, and up to `maxExamples` examples (examples whose excerpt shares words with `forText` first, then newest).

- [ ] **Step 1: Write failing tests:**
  - `template profile validates`: `loadProfile('deployments/_template/profile.yaml')` doesn't throw, and `trial===true`.
  - `rejects 16th tracked group`: `trackGroup` × 16 → the 16th throws `TrackLimitError`.
  - `labelFor matches phone by digits`: person `+91 98765-43210`, labelFor(`919876543210@s.whatsapp.net`) → label `client`.
  - `context includes all rules and caps examples`: 3 rules + 20 examples → output contains all 3 rule texts and exactly 8 example excerpts.
  - `save then load round-trips`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Write the template with commented placeholders for every field (no real numbers).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: per-person profile and prompt context`.

### Task 3: LLM client, fake, and priority proxy

**Files:**
- Create: `src/llm/client.ts`, `llm-proxy/src/server.ts`, `tests/fakes.ts`
- Test: `tests/llm/client.test.ts`, `tests/llm/proxy.test.ts`

**Interfaces:**
- Produces: `createLlmClient(cfg: Config, fetchImpl = fetch): LlmClient`. It POSTs to `${llmProxyUrl}/api/chat` (`format: 'json'` for `json`, `stream:false`, model chosen by `size`) and `/api/embed`, with header `x-priority: <Priority>`.
- Produces: `class LlmFormatError extends Error`.
- Produces: `startProxy({port, ollamaUrl, concurrency = 1}): Promise<{close(): Promise<void>}>`. It accepts any `/api/*` request, queues it by `x-priority` (lower rank first, FIFO within a rank) and forwards it to Ollama.
- Produces (`tests/fakes.ts`): `class FakeLlm implements LlmClient` with `queueJson(value)`, `queueText(value)`, `failNext(err)`, `calls: {kind, system, user, priority}[]`, and `embed` returning deterministic 768-dim vectors from a word hash (so similar texts score close). `class FakeWa implements WaPort` with `sent: string[]` and `groups`. `makeMsg(partial): NormalizedMessage` with sane defaults.

- [ ] **Step 1: Write failing tests:**
  - `json validates against schema`: the fake fetch returns `{"message":{"content":"{\"a\":1}"}}`, schema `z.object({a:z.number()})` → `{a:1}`.
  - `retries once on invalid JSON then throws LlmFormatError`: the fake fetch returns `not json` twice → rejects with `LlmFormatError`, and fetch was called exactly 2 times.
  - `sends x-priority header` = `ask`.
  - proxy `serves higher priority first`: concurrency 1, a stub Ollama that holds the first request; queue `backfill`, `classify`, `ask` → stub receives order `[first, ask, classify, backfill]`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the client, the proxy (`node:http`, no framework) and the fakes.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: llm client and priority proxy`.

### Task 4: Normalize Baileys messages and prefilter

**Files:**
- Create: `src/ingest/normalize.ts`, `src/ingest/prefilter.ts`, `tests/fixtures/baileys/*.json` (hand-made, anonymized `WAMessage` samples: text, extendedText with quote and mention, image with caption, document, audio, sticker, reaction, protocol revoke, protocol edit, status broadcast, group text)
- Test: `tests/ingest/normalize.test.ts`

**Interfaces:**
- Consumes: Baileys `proto.IWebMessageInfo` type only (type import).
- Produces: `type WaEvent = {kind:'message', msg: NormalizedMessage} | {kind:'delete', id: string} | {kind:'edit', id: string, text: string} | {kind:'ignore'}`
- Produces: `normalize(raw: proto.IWebMessageInfo, ownJid: string, isHistory: boolean): WaEvent`. Status broadcasts, reactions and protocol messages other than revoke/edit → `ignore`. `mentionsOwner` is true if `contextInfo.mentionedJid` includes `ownJid` **or** `contextInfo.participant === ownJid` (a reply to the owner's message).
- Produces: `shouldClassify(m: NormalizedMessage): boolean`. False for: no text and no caption; stickers; text that, after trimming, is ≤ 3 chars, emoji-only, or matches the ack list (`ok, okay, k, thanks, thank you, thx, 👍, noted, sure, done, yes, no, hmm`, case-insensitive, trailing punctuation ignored).

- [ ] **Step 1: Write failing tests:** one per fixture asserting the `WaEvent` kind and key fields (e.g. image → `mediaType:'image'`, `mediaCaption` set, `text:null`; revoke → `{kind:'delete', id}`; quoted reply to owner → `mentionsOwner:true`). Plus `shouldClassify` table: `"ok 👍"`→false, `"🙏🙏"`→false, `"Thanks!"`→false, `"Can you send the keyword report?"`→true, image with caption `"invoice attached, pls check"`→true.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: normalize baileys events and prefilter`.

### Task 5: Classification, items and closing

**Files:**
- Create: `src/llm/prompts.ts` (classification + closing prompts), `src/items/classify.ts`, `src/items/close.ts`
- Test: `tests/items/classify.test.ts`, `tests/items/close.test.ts`

**Interfaces:**
- Consumes: `Db` + repo (Task 1), `Profile` + `renderProfileContext` + `labelFor` (Task 2), `LlmClient` (Task 3).
- Produces: `classifyBatch(deps: {db, llm, profile}, msgs: NormalizedMessage[], priority: Priority): Promise<void>`. One `llm.json` call per batch with `size:'small'`. Schema: `{ results: { messageId: string, kind: 'request'|'lead'|'expected_reply'|'none', summary: string }[] }`. For `request`/`lead` it inserts an item. For `expected_reply` it closes the matching open expectation in the chat and inserts a closed item of kind `expected_reply` (so digests can show "Replies you were expecting"). It sets `classify_status='done'` on all msgs.
- Produces: `classifyOwnMessage(deps, m): Promise<void>`. Owner/team outbound: asks the model (`size:'small'`) `{ expectsReply: boolean, summary: string, addressesItemIds: number[] }`, given the open items in that chat. It closes the listed items (`owner_reply` or `team_reply`) and inserts an expectation if `expectsReply`.
- Produces: `expireStale(db, profile, now): number`. Open items older than `staleAfterDays` → `stale` (closedBy `auto_expire`).
- Produces: `isTeam(profile, senderJid): boolean`.

- [ ] **Step 1: Write failing tests** (FakeLlm):
  - `request in tracked group creates open item` with summary from the model.
  - `none result creates no item and marks done`.
  - `owner reply closes addressed item with owner_reply`.
  - `team member reply closes item with team_reply`: sender listed as `team` in the profile.
  - `client answer closes expectation and records expected_reply item`.
  - `expireStale marks 8-day-old open item stale` with `staleAfterDays:7`.
  - `prompt includes profile rules`: `FakeLlm.calls[0].system` contains a rule text.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Prompts state the label of the chat (client/purpose for tracked groups) and the sender's label from `labelFor`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: open-item classification and closing`.

### Task 6: Ingest pipeline with routing, batching, backfill and retry

**Files:**
- Create: `src/ingest/batcher.ts`, `src/ingest/pipeline.ts`
- Test: `tests/ingest/pipeline.test.ts`

**Interfaces:**
- Consumes: `WaEvent`, `shouldClassify` (Task 4), `classifyBatch`, `classifyOwnMessage`, `isTeam` (Task 5), repo (Task 1).
- Produces: `class GroupBatcher { constructor(windowMs: number, flush: (chatId: string, msgs: NormalizedMessage[]) => Promise<void>, clock?); add(m); flushAll(): Promise<void> }`. The timer starts at the first message of a burst, and one flush covers all messages collected in the window.
- Produces: `createPipeline(deps: {db, llm, profile: () => Profile, cfg, batcher?, now?: () => number}): { handle(e: WaEvent): Promise<void>; retryPending(): Promise<number> }`.
  Routing for an incoming `message` event, in order:
  1. `upsertChat`. If `upsertMessage` returns false → stop (duplicate).
  2. Skip classification (`classify_status='skipped'`) if the chat is muted, the profile's `onboarding==='pending'` and the chat is the self-chat, or `!shouldClassify(m)`.
  3. Embed text/caption (`priority` `backfill` if `isHistory` else `classify`). On failure, leave it un-embedded; `retryPending` re-embeds.
  4. If `isHistory` and `ts < now - backfillDays` → `skipped`.
  5. `fromMe` or sender is team → `classifyOwnMessage`.
  6. Individual chat → `classifyBatch([m])`. Tracked group → `batcher.add(m)`. Untracked group → classify only if `mentionsOwner`, else `skipped`.
  7. Any LLM error (including `LlmFormatError`) → `classify_status='pending'`, logged, not thrown.
  `delete` → `deleteMessage`. `edit` → `updateMessageText` + re-embed.
  `retryPending()` re-runs classification and embedding for pending rows (oldest first, limit 50) and returns the count done.

- [ ] **Step 1: Write failing tests:**
  - `duplicate message is ignored`: handle the same event twice → one LLM classify call.
  - `stores message and marks pending when LLM fails`: `FakeLlm.failNext`. The message exists with `classify_status='pending'`. After `retryPending()` with a working fake → `done`, and the item exists.
  - `tracked group messages are batched`: 3 messages within the window → one `classifyBatch` call with 3 msgs (fake clock).
  - `untracked group without mention is skipped; with mention is classified`.
  - `history older than 14 days is stored and embedded but not classified`.
  - `delete event removes message, vector and item`.
  - `group rename keeps tracked flag and client mapping`: a message from a tracked JID arrives with a new `chatName` → still batched as tracked, and the chat name is updated.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: ingest pipeline with batching, backfill cutoff and retry`.

### Task 7: Search and Ask

**Files:**
- Create: `src/search/search.ts`, `src/ask/answer.ts` (prompts added to `src/llm/prompts.ts`)
- Test: `tests/ask/answer.test.ts`

**Interfaces:**
- Consumes: repo, `LlmClient`, `Profile`/`labelFor`.
- Produces: `searchMessages(db, llm, q: {text: string, chatIds?: string[], since?: number, k?: number /* 12 */}): Promise<(NormalizedMessage & {score: number})[]>`. It uses sqlite-vec KNN, then filters; over-fetch `k*5` before filtering.
- Produces: `chatIdsForClient(db, profile, clientName): string[]`. The client's one-to-one chat (by phone in `people`) plus all tracked groups whose `client` matches (case-insensitive, substring).
- Produces: `answerQuestion(deps: {db, llm, profile}, question: string): Promise<string>`.
  1. `llm.json` (`ask`, `small`) → `{ intent: 'open_items'|'search', client: string|null, sinceDays: number|null, kinds: ItemKind[] }`.
  2. Gather: open/recent items for the scoped chats (`open_items`), and/or `searchMessages` scoped to `chatIdsForClient` when a client is named.
  3. If nothing was gathered → return exactly `I couldn't find anything about that in your chats.`
  4. Otherwise `llm.text` (`ask`, `large`) with the numbered sources, then append a `Sources:` block built **in code** (not by the model): `[n] <chat name> · <sender> · <d MMM, HH:mm>`, plus ` · https://wa.me/<digits>` for individual chats only. Media-only sources render as `sent a <type> — open chat`.

- [ ] **Step 1: Write failing tests:**
  - `client question spans one-to-one and tracked groups`: client "Sharma Traders" has a DM plus 2 tracked groups. The gathered sources include messages from all 3 chat ids.
  - `answer includes Sources block with wa.me link only for individual chats`.
  - `returns not-found sentence when nothing matches`: the exact string.
  - `media-only source renders as "sent a document — open chat"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: cited question answering over chats`.

### Task 8: Digest builder and scheduler

**Files:**
- Create: `src/digest/build.ts`, `src/digest/scheduler.ts` (prompts in `prompts.ts`)
- Test: `tests/digest/build.test.ts`, `tests/digest/scheduler.test.ts`

**Interfaces:**
- Consumes: repo, `LlmClient`, `Profile`, `expireStale` (Task 5).
- Produces: `buildDigest(deps: {db, llm, profile, now}, period: {start: number, end: number}, opts?: {catchingUp?: boolean}): Promise<string[]>` (chunks ready to send). The sections, in this order and **headed in code**, are `*Waiting on you*` (open request items from clients/VIPs/tracked groups, oldest first), `*New leads*`, `*Replies you were expecting*`, `*Everything else*` (an LLM summary of other non-muted activity, `large`, `digest`, followed by code-built media lines for client/tracked chats: `• Sharma · Website group sent a document at 3:42 PM — open chat`, with a wa.me link for individual chats), and `*Gone stale*` if there are any. Each item line looks like `• Sharma · SEO group: asked for keyword report — 2d ago`. Empty sections are omitted. A trial adds the first line `🧪 Trial digest — reply with corrections anytime.` `catchingUp` adds `⏳ Still catching up on history.` With no activity at all → a single line `Nothing new since <time>.`
- Produces: `splitForWhatsApp(text: string, max = 3500): string[]`. It splits at blank lines, then at single newlines, and never mid-line unless a line is longer than `max`.
- Produces: `startDigestScheduler(deps: {db, llm, profile: () => Profile, wa: WaPort, isCatchingUp: () => boolean}): { reschedule(): void; runNow(): Promise<void>; stop(): void }`. It uses `node-cron` with `{timezone: profile.timezone}` for each `digest.times` entry, skips when `profile.paused`, sends each chunk via `wa.sendToSelf`, records the digest, and sets the period from `lastDigest().sent_at` (or 24h back) to now.

- [ ] **Step 1: Write failing tests:**
  - `sections in order with waiting-on-you oldest first`.
  - `trial header present when trial is on`.
  - `group items show client and purpose`.
  - `media from tracked chat listed with open-chat pointer`.
  - `splits digest into chunks under 3500 chars at line boundaries`: a 9000-char input → every chunk ≤ 3500, and no line is broken.
  - `paused profile sends nothing`, and `runNow sends chunks to self and records digest` (FakeWa).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: scheduled digests`.

### Task 9: Self-chat commands, confirmations and undo

**Files:**
- Create: `src/commands/commands.ts` (prompt in `prompts.ts`)
- Test: `tests/commands/commands.test.ts`

**Interfaces:**
- Consumes: profile mutations (Task 2), repo, `LlmClient`, `WaPort.listGroups`, `buildDigest`/scheduler `runNow` (Task 8).
- Produces: the union type `Command` with these variants: `{type:'correction', excerpt, label}`, `{type:'add_rule', text}`, `{type:'tag', phone, name, label}`, `{type:'mute', target}`, `{type:'unmute', target}`, `{type:'set_digest', times?, maxLength?}`, `{type:'show_learned'}`, `{type:'forget_rule', id}`, `{type:'list_groups'}`, `{type:'track_group', index, client, purpose}`, `{type:'untrack_group', index}`, `{type:'close_item', who}`, `{type:'digest_now'}`, `{type:'end_trial'}`, `{type:'pause'}`, `{type:'resume'}`, `{type:'undo'}`, `{type:'confirm'}`, `{type:'cancel'}`, `{type:'not_a_command'}`.
- Produces: `parseCommand(llm, text, lastAgentMessage: string | null): Promise<Command>` (`ask`, `small`). The last agent message is passed so that "that's not a lead" can refer to the item it just listed.
- Produces: `executeCommand(deps: {db, llm, wa, profilePath, getProfile, setProfile, runDigestNow}, cmd: Command, now: number): Promise<string>` (the reply text).
  - **Destructive** (`forget_rule`, `mute`, `end_trial`, `untrack_group`, `close_item` when it matches more than one item): store in `pending_actions` and reply `About to <description>. Reply "yes" to confirm.` `confirm` runs the newest pending action from the last 10 min. An older one gets `That request expired — please ask again.`
  - **Additive** (`correction`, `add_rule`, `tag`, `track_group`, `set_digest`, `unmute`): apply, write an `undo_log` entry, reply `Done: <description>. Reply "undo" to revert.`
  - `list_groups` replies with a numbered list of `wa.listGroups()` and marks tracked ones with ✅. The numbering is kept in memory for `track_group`/`untrack_group` by index.
  - `track_group` at the limit replies `You're already tracking 15 groups — untrack one first.`
  - `show_learned` lists rules `#id text` and the count of examples.

- [ ] **Step 1: Write failing tests:**
  - `forget_rule waits for yes`: the rule is still present after execute; after `confirm` it's gone.
  - `confirm after 10 minutes expires`.
  - `tag applies immediately and undo reverts`.
  - `track_group by list index stores jid, client and purpose`.
  - `16th track_group is refused with limit message`.
  - `correction with lastAgentMessage adds labelled example`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: self-chat commands with confirm and undo`.

### Task 10: Onboarding interview

**Files:**
- Create: `src/onboarding/interview.ts`
- Test: `tests/onboarding/interview.test.ts`

**Interfaces:**
- Consumes: Profile (Task 2), `LlmClient`, `WaPort`.
- Produces: `QUESTIONS: string[]`, in this order: your business and role; your key clients (name + number); your team members in client groups (name + number); what counts as a lead for you; what counts as urgent; what to ignore/mute; which questions you expect to ask me; digest times and length; then a final step that lists groups and asks which to track (up to 15) and for which client/purpose. Always include a privacy line in the first message: `Everything stays on this server. The person who runs the server can technically access it.`
- Produces: `createInterview(deps: {llm, wa, getProfile, setProfile}): { start(): Promise<void>; onAnswer(text: string): Promise<'continue'|'done'> }`. Progress is stored in the profile as `onboardingStep` (add `onboardingStep: number` to the schema, default 0). Each answer is turned into profile fields by `llm.json` (`ask`, `small`) with a per-question zod schema. When it finishes, it sends a summary of the profile, sets `onboarding:'done'` and replies `Setup done. I'm in trial mode — correct me anytime.`

- [ ] **Step 1: Write failing tests:**
  - `start sends first question with privacy line`.
  - `answers advance steps and populate people with labels`: queued fake JSON for clients → `people` contains a `client` entry.
  - `interview resumes at stored step after restart`.
  - `group step tracks chosen groups by jid`.
  - `finishing sets onboarding done and sends summary`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat: first-run onboarding interview`.

### Task 11: Self-chat router, Baileys adapter and app wiring

**Files:**
- Create: `src/wa/router.ts`, `src/wa/baileys.ts`, `src/app.ts`, `src/main.ts`
- Test: `tests/wa/router.test.ts`, `tests/app.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces: `createRouter(deps: {db, wa, interview, parseCommand, executeCommand, answerQuestion, getProfile}): { onSelfChatMessage(m: NormalizedMessage): Promise<void> }`.
  1. If `isSentByAgent(db, m.id)` → ignore.
  2. If onboarding is pending → `interview.onAnswer`.
  3. Otherwise `parseCommand`, and anything other than `not_a_command` → `executeCommand`.
  4. Otherwise `answerQuestion`.
  Every reply goes through a `send` helper that calls `wa.sendToSelf` and then `recordSentByAgent`.
- Produces: `createBaileysWa(cfg, onEvent: (e: WaEvent) => void): Promise<WaPort & {close(): Promise<void>}>`.
  - `useMultiFileAuthState(<dataDir>/auth)`, printing the QR code with `qrcode-terminal`.
  - Reconnect with backoff (1s → 60s cap) except on `DisconnectReason.loggedOut`. On logout, log `LOGGED OUT — re-link required` and exit with code 2.
  - `messages.upsert` → `normalize` with `isHistory = type === 'append'`; `messaging-history.set` → `normalize` each with `isHistory=true`.
  - `sendToSelf` sends to `jidNormalizedUser(sock.user.id)` only.
  - `listGroups` uses `groupFetchAllParticipating`.
  - Mark the socket `markOnlineOnConnect:false` and never send read receipts.
- Produces: `startApp(cfg): Promise<void>` (`app.ts`). It wires db, profile file watcher (reload on change), llm, pipeline, router, scheduler, a `retryPending` interval (every 5 min), `expireStale` (hourly) and the backfill-catching-up flag (true until no `messaging-history.set` has been seen for 10 min). Self-chat messages (`chatId === ownJid`, after normalize) go to the router and are **not** classified. Everything else goes to the pipeline.

- [ ] **Step 1: Write failing tests** (router with fakes; app test with FakeWa and a fake event source injected through an exported `startAppWith(deps)`):
  - `ignores messages the agent sent itself`: a digest message id recorded via `send` and then echoed back → no parse/answer calls.
  - `routes to interview while onboarding pending`.
  - `command goes to executeCommand, other text to answerQuestion`.
  - `all replies go to self only`: after a full app scenario (onboarding done, client request ingested, `digest now`, a question), every `FakeWa.sent` entry came from `sendToSelf` (FakeWa has no other send method), and `sent.length > 0`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Keep `baileys.ts` the only Baileys import site besides type imports in `normalize.ts`.
- [ ] **Step 4:** Run `npx vitest run` → all PASS. Run `npx tsc --noEmit` → clean.
- [ ] **Step 5:** Commit `feat: self-chat router, baileys adapter and app wiring`.

### Task 12: Packaging, setup for new people, local dev mode, README

**Files:**
- Create: `docker/Dockerfile` (node:20-slim, build-essential for better-sqlite3, non-root user, `/data` volume), `docker/Dockerfile.proxy`, `docker-compose.yml`, `deployments/_template/.env.example`, `scripts/new-person.sh`, `README.md`

**Interfaces:**
- `docker-compose.yml`: services `ollama` (image `ollama/ollama`, volume `ollama-models`, network `llm` internal, no ports), `llm-proxy` (networks `llm` + `agents`, both `internal: true`, no ports), and one service per person generated by the script into `docker-compose.override.yml` as `agent-<name>` (env_file `deployments/<name>/.env`, volume `./deployments/<name>:/data`, networks `agents` + a default egress network so Baileys can reach WhatsApp; `restart: unless-stopped`). Agents are **not** on the `llm` network, so they can only reach Ollama through the proxy.
- `scripts/new-person.sh <name> [timezone]`: validates the name (`^[a-z0-9-]+$`), refuses if the folder exists, copies `_template`, writes `.env` with `TIMEZONE`, appends the service to the override file, and prints the next commands (`docker compose up -d agent-<name>`, then `docker compose logs -f agent-<name>` to scan the QR code).
- Local dev: `npm run dev` with `LLM_PROXY_URL=http://localhost:11435` and `npm run proxy` pointing at a local Ollama. Document it in the README.
- README sections: what it does; privacy statement (verbatim from Task 10); VPS requirements (GoDaddy **VPS**, ≥16 GB RAM recommended, Docker); first-time model pull (`docker compose exec ollama ollama pull <models>`); adding a person; self-chat command cheat-sheet; encryption at rest (recommend an encrypted volume such as LUKS for `deployments/`; state that this protects against disk theft/host, not the operator); backups (`sqlite3 agent.db ".backup"` + `profile.yaml`; **do not** copy `auth/` between people); the WhatsApp restriction risk warning.

- [ ] **Step 1:** Write the files.
- [ ] **Step 2:** Run `docker compose config -q` → exit 0 (if Docker is available; otherwise check the YAML with `npx yaml valid docker-compose.yml`).
- [ ] **Step 3:** Run `bash scripts/new-person.sh test-user Asia/Kolkata` → creates `deployments/test-user/` and an override entry. Run it again → refuses with a non-zero exit. Clean up the test folder and override entry.
- [ ] **Step 4:** Run `npm run build` → succeeds. Run `npx vitest run` → all PASS.
- [ ] **Step 5:** Commit `chore: docker packaging, new-person script and README`.

### Task 13: Live smoke test (on the owner's machine or VPS, not in CI)

This needs a real WhatsApp account and Ollama, so it runs where the owner deploys. It's a manual checklist added to the README as "First run checklist", and the owner ticks it off:

- [ ] `docker compose up -d ollama llm-proxy`, pull the models, then a test chat through the proxy returns text.
- [ ] `bash scripts/new-person.sh owner Asia/Kolkata` → `up -d agent-owner` → QR code shown → linked.
- [ ] The onboarding interview arrives in "Message yourself". Complete it, tracking at least 2 client groups.
- [ ] Have a test contact send "Can you share the SEO report?" in a tracked group → within ~3 min, "digest now" lists it under *Waiting on you*.
- [ ] Reply to it from the phone → the next "digest now" no longer lists it.
- [ ] Ask "has <client> responded on the proposal?" → the answer has a Sources block.
- [ ] Send "that's not a lead" after a digest → "Done … undo". "show what you've learned" lists it.
- [ ] Confirm no message was sent to anyone except yourself (check the phone's chat list).
