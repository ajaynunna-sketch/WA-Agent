# Natural Conversation, Numbered Digest Items, Persona Setup — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner talks to the assistant in plain English. Digest items are numbered and can be acted on. Replies to a digest are understood in context. When the assistant is unsure it asks instead of giving a rigid reply. A new person is set up from a written persona.

**Architecture:** A new `src/conversation/` layer replaces the router's parse → execute → answer branch:
- deterministic shortcuts first, with no LLM call;
- then a small-model "understand" step that sees the referenced digest's numbered entries and the quoted text;
- then dispatch to item actions, feedback learning, the existing command handlers (settings) or question answering;
- clarifying questions when unclear.

Digests store their numbered entries and the ids of the WhatsApp messages they were sent as. Persona onboarding replaces the 9-question interview for new deployments.

**Tech Stack:** Node 22, TypeScript ESM strict, vitest 5, zod 4, better-sqlite3, Baileys 7.0.0-rc14, Ollama via llm-proxy.

**Spec:** `docs/superpowers/specs/2026-12-01-natural-conversation-design.md` (it builds on `docs/superpowers/specs/2026-11-30-whatsapp-agent-design.md`).

## Global Constraints

- The only WhatsApp send is `WaPort.sendToSelf`. No new send path.
- No message content leaves the machine. All SQL goes in `src/db/repo.ts`. Schema changes are new migrations appended to `MIGRATIONS` in `src/db/schema.ts`; never edit existing ones.
- Untrusted text (messages, quoted text, persona, digest lines) is JSON-quoted in prompts, and prompts mark it as data.
- Shortcuts make **no LLM call**. Target: a typical reply takes under about 10 s on the 3B model.
- Digest windows: at least **1 hour**, at most **30 days** (720 hours).
- A pending clarification or confirmation expires after **10 minutes**. Only one is pending at a time; a new one replaces the old one.
- **A number without a quote** refers to the most recent digest, scheduled or on-demand. If that digest is older than **24 hours**, done/close actions ask for confirmation first, quoting the item. "Show" never asks.
- **Undo is one step per owner message.**
- Replies are plain English and never validation-style. After learning something, say what changed and mention "undo".
- Model roles: a new `LLM_MODEL_UNDERSTAND` env var (default: `LLM_MODEL_SMALL`) is used by the understand step and persona expansion.

## Review Focus

1. **Owner swipe-replies to a non-digest assistant message** (e.g. an answer) and says "2 is done". The number resolves against the most recent digest, not the quoted text. → Task 3 test `number with quote of a non-digest message uses latest digest`.
2. **A number out of range, or an item already closed.** The reply is friendly and nothing changes. → Task 4 test `out-of-range and already-closed items are explained, not acted on`.
3. **A clarification is pending, then an unrelated question arrives.** The question is answered normally; only a bare option ("1", "the first", or the option's words) resolves the clarification. → Task 6 test `unrelated message while clarification pending is handled normally`.
4. **The model is down.** Shortcuts still work. Anything that needs the understand step gets the "model isn't reachable" reply. → Task 6 test `shortcuts work with failing LLM; understand failure gives model-down reply`.
5. **A long persona, or one with no usable facts** ("just a guy"). Expansion still produces a valid profile and asks for what's missing. → Task 7 test `thin persona yields valid profile and asks follow-up`.

---

## File Structure

```
src/
  types.ts                       + NormalizedMessage.quotedText?: string | null
  config.ts                      + modelUnderstand (LLM_MODEL_UNDERSTAND)
  llm/client.ts                  size 'understand' → cfg.modelUnderstand
  ingest/normalize.ts            + quotedText from contextInfo.quotedMessage
  profile/profile.ts             + persona: string (default ''), personaStage
  db/schema.ts                   + migration 5: digest_messages, digest_entries
  db/repo.ts                     + digest entry / digest message / getItem / getDigest functions
  digest/build.ts                numbered lines; returns { chunks, entries }
  digest/scheduler.ts            window in hours; records chunk ids + entries
  conversation/shortcuts.ts      matchShortcut (pure, no LLM)
  conversation/references.ts     currentDigestRef, matchEntriesByText
  conversation/clarify.ts        pending clarification store / choice resolution
  conversation/understand.ts     small-LLM understand step (lenient schema)
  conversation/item-actions.ts   show / done / relabel / learn / question on numbered items
  conversation/feedback.ts       learnFeedback: plain-English statements → rules, mutes, settings, examples
  conversation/help.ts           HELP_TEXT
  conversation/handle.ts         handleOwnerMessage orchestrator
  onboarding/persona.ts          expandPersona, personaSummary, createPersonaOnboarding
  wa/router.ts                   delegates to converse()
  app.ts                         wiring
deployments/_template/persona.md  operator template
README.md                        new usage section
```

## Shared Types (Task 1 creates them in the named files)

```ts
// src/db/repo.ts
export interface DigestEntry { n: number; itemId: number | null; messageId: string | null; chatId: string; line: string }
// src/conversation/references.ts
export interface DigestRef { digestId: number; sentAt: number; entries: DigestEntry[]; quoted: boolean }
// src/conversation/shortcuts.ts
export type ItemVerb = { kind: 'show' } | { kind: 'done' } | { kind: 'label'; label: string } | { kind: 'question'; text: string };
// src/conversation/handle.ts
export type OwnerAction =
  | { t: 'digest'; sinceHours?: number }
  | { t: 'items'; numbers: number[]; verb: ItemVerb }
  | { t: 'question'; text: string }
  | { t: 'feedback'; text: string }
  | { t: 'setting'; text: string }            // parsed with the existing parseCommand
  | { t: 'persona'; text: string }
  | { t: 'help' } | { t: 'confirm' } | { t: 'cancel' } | { t: 'undo' }
  | { t: 'list_groups' } | { t: 'show_learned' };
```

---

### Task 1: Storage for numbered digests, quoted text, persona field, understand model

**Files:** Modify `src/db/schema.ts`, `src/db/repo.ts`, `src/types.ts`, `src/ingest/normalize.ts`, `src/profile/profile.ts`, `src/config.ts`, `src/llm/client.ts`, `src/digest/build.ts`, `src/digest/scheduler.ts`, `src/commands/commands.ts` (runDigestNow type only), `src/app.ts`. Tests: `tests/db/repo.test.ts`, `tests/ingest/normalize.test.ts`, `tests/digest/build.test.ts`, `tests/digest/scheduler.test.ts`, `tests/profile/profile.test.ts`, `tests/llm/client.test.ts`.

**Interfaces:**
- Migration 5:
  - `CREATE TABLE digest_messages (message_id TEXT PRIMARY KEY, digest_id INTEGER NOT NULL)`
  - `CREATE TABLE digest_entries (digest_id INTEGER NOT NULL, n INTEGER NOT NULL, item_id INTEGER, message_id TEXT, chat_id TEXT NOT NULL, line TEXT NOT NULL, PRIMARY KEY (digest_id, n))`
- Repo: `insertDigestEntries(db, digestId, entries: DigestEntry[])`, `digestEntries(db, digestId): DigestEntry[]` (ordered by n), `recordDigestMessage(db, messageId, digestId)`, `digestIdForMessage(db, messageId): number | undefined`, `getDigest(db, id): Digest | undefined`, `getItem(db, id): Item | undefined`.
- `NormalizedMessage.quotedText?: string | null`: the text of `contextInfo.quotedMessage` (conversation, extendedTextMessage.text, or a media caption), cut to 4000 chars.
- Profile:
  - `persona: z.string().default('')`
  - `personaStage: z.enum(['none','need_persona','confirm','groups','done']).default('none')`
- Config: `modelUnderstand` (env `LLM_MODEL_UNDERSTAND`, default = `modelSmall`). `LlmClient` size gains `'understand'`, which maps to that model. Update the `Priority`/size types in `src/types.ts` accordingly.
- `buildDigest(...)` now returns `Promise<{ chunks: string[]; entries: DigestEntry[] }>`.
  - Item lines become `${n}. *${label}* — ${summary}  _(${age})_`.
  - Media lines become `${n}. 📎 *${label}* sent …`.
  - Numbering is continuous across sections in display order: Waiting, Leads, Expected, Everything-else media, Stale.
  - The LLM "Everything else" bullets are not numbered.
  - The digest options take `windowLabel` as before.
- Scheduler:
  - `DigestWindow { sinceHours?: number }`; `runNow(w?: DigestWindow)`.
  - Label: `windowText(hours)` gives "the last N hours" (<24), "the last 24 hours" (24), "the last N days" (multiples of 24), "the last week" (168), else "the last N hours".
  - After sending, it calls `insertDigest` and then `insertDigestEntries`, and `recordDigestMessage` for every chunk id.
- `CommandDeps.runDigestNow: (w: { sinceHours?: number }) => Promise<void>`. The existing `digest_now.sinceDays` maps to `sinceHours = days*24`.

- [ ] **Step 1: Failing tests**
  - `digest entries and chunk ids round-trip`: insert a digest, its entries and 2 chunk ids; `digestIdForMessage(chunk2)` gives the digest id; entries come back ordered by n.
  - `quotedText is taken from contextInfo.quotedMessage`: add a `quotedMessage: { conversation: 'digest text' }` to the extended-quote fixture → `quotedText === 'digest text'`.
  - `numbered lines continue across sections`: the existing sections fixture produces `1. *Sharma · SEO group* —`, `2. *Mr Sharma* —`, then `3.` in New leads. `entries[0].itemId` is the keyword-report item, and `entries.map(e => e.n)` equals `[1..N]`.
  - `runNow records chunk ids and entries`: after `runNow()`, `digestIdForMessage('sent-1')` equals `lastDigest(db).id`, and `digestEntries` is non-empty when there are items.
  - `window in hours`: `runNow({ sinceHours: 6 })` gives a period of 6 h and the header `📅 *Digest for the last 6 hours*`.
  - The profile defaults `persona === ''` and `personaStage === 'none'`.
  - The client uses `modelUnderstand` for size `'understand'`.
- [ ] **Step 2:** Run the new tests; they fail.
- [ ] **Step 3:** Implement. Update the existing digest, scheduler and command tests for the new return shape and line format.
- [ ] **Step 4:** `npx vitest run` and `npx tsc --noEmit` pass.
- [ ] **Step 5:** Commit `feat: numbered digest entries, quoted text, persona fields, understand model`.

### Task 2: Shortcuts (no LLM)

**Files:** Create `src/conversation/shortcuts.ts`. Test `tests/conversation/shortcuts.test.ts`.

**Interfaces:**
- `export type Shortcut = { t: 'confirm' } | { t: 'cancel' } | { t: 'undo' } | { t: 'help' } | { t: 'digest'; sinceHours?: number } | { t: 'list_groups' } | { t: 'show_learned' } | { t: 'choose'; option: number } | { t: 'items'; numbers: number[]; verb: ItemVerb }`
- `export function matchShortcut(text: string, ctx: { now: number; timezone: string; clarificationPending: boolean }): Shortcut | null`
- Normalise first: lowercase, trim, collapse spaces, strip trailing punctuation and emoji, and drop leading fillers ("please", "pls", "can you", "could you", "send me", "give me", "show me the", "ok").

- [ ] **Step 1: Failing test table** (`expect(matchShortcut(input, ctx)).toEqual(out)`, with `now = Date.UTC(2026,11,3,10,0)` = 15:30 IST, `timezone = 'Asia/Kolkata'`, no clarification pending unless stated):

| input | expected |
|---|---|
| `yes`, `Yes please`, `ok do it`, `confirm` | `{t:'confirm'}` |
| `no`, `cancel`, `don't` | `{t:'cancel'}` |
| `undo`, `undo that` | `{t:'undo'}` |
| `help`, `what can you do?` | `{t:'help'}` |
| `digest`, `digest now`, `send digest` | `{t:'digest'}` |
| `digest for last 2 days`, `Digest for the last 2 days.`, `summary of last 2 days` | `{t:'digest',sinceHours:48}` |
| `digest last 6 hours`, `last 6 hrs digest` | `{t:'digest',sinceHours:6}` |
| `digest for today` | `{t:'digest',sinceHours:16}` (since local midnight, rounded up, min 1) |
| `digest for yesterday` | `{t:'digest',sinceHours:40}` (since the previous local midnight) |
| `digest this week`, `weekly digest` | `{t:'digest',sinceHours:168}` |
| `digest for last 90 days` | `{t:'digest',sinceHours:720}` (capped) |
| `list my groups`, `show groups` | `{t:'list_groups'}` |
| `what have you learned`, `show what you've learned` | `{t:'show_learned'}` |
| `2 done`, `done 2`, `#2 is done`, `2 handled`, `replied to 2` | `{t:'items',numbers:[2],verb:{kind:'done'}}` |
| `1 and 3 are done`, `1,3 done` | `{t:'items',numbers:[1,3],verb:{kind:'done'}}` |
| `show 2`, `show me 2`, `open 2`, `details 2`, `what's 2` | `{t:'items',numbers:[2],verb:{kind:'show'}}` |
| `2 is not a lead`, `2 isn't a lead` | `{t:'items',numbers:[2],verb:{kind:'label',label:'not a lead'}}` |
| `2 is a lead`, `3 is urgent`, `3 not urgent` | label verbs `'lead'`, `'urgent'`, `'not urgent'` |
| `2` with `clarificationPending:true` | `{t:'choose',option:2}` |
| `2` with `clarificationPending:false` | `{t:'items',numbers:[2],verb:{kind:'show'}}` |
| `what did 2 ask about the invoice?` | `null` (questions go to the understand step) |
| `has Sharma replied?`, `Gupta is always urgent`, `digest at 9am` | `null` |

- [ ] **Step 2:** Run; it fails.
- [ ] **Step 3:** Implement with regexes. Day boundaries use `Intl.DateTimeFormat` in the timezone.
- [ ] **Step 4:** Passes.
- [ ] **Step 5:** Commit `feat(conversation): instant shortcuts for common phrasings`.

### Task 3: Digest references and clarification state

**Files:** Create `src/conversation/references.ts` and `src/conversation/clarify.ts`. Tests `tests/conversation/references.test.ts` and `tests/conversation/clarify.test.ts`.

**Interfaces:**
- `currentDigestRef(db, quotedId: string | null): DigestRef | null`. If `quotedId` maps to a digest (`digestIdForMessage`), use that digest with `quoted: true`. Otherwise use `lastDigest(db)` with `quoted: false`. Return null when there are no digests.
- `matchEntriesByText(ref: DigestRef, text: string): DigestEntry[]` matches the entries whose label or summary words (≥ 3 letters, ignoring stopwords such as `the, one, item, about, from, that, this, what, did, ask`) appear in the text. "The Priya one" → Priya's entry. When several entries share a matched word, all are returned.
- Clarifications are stored in `pending_actions` with payload `{ kind: 'clarify', question: string, options: { label: string; action: OwnerAction }[] }`:
  - `askClarification(db, now, question, options): string` clears other pending actions, stores this one, and returns `"${question}\n1) …\n2) …\nReply with the number."`. At most 3 options.
  - `pendingClarification(db, now): { question; options } | null` returns only clarify payloads younger than 10 minutes.
  - `resolveChoice(pending, text): OwnerAction | null` accepts the option number, "first/second/third", or text that matches one option's words.
- `src/commands/commands.ts`: `confirm()` ignores clarify payloads, and `stash()` clears pending clarifications. Keep "one pending at a time".

- [ ] **Step 1: Failing tests**
  - `swipe-reply to chunk 2 resolves the whole digest`.
  - `number with quote of a non-digest message uses latest digest`: the quoted id is an agent answer, so `ref.digestId === lastDigest.id` and `ref.quoted === false`.
  - `"the Priya one" matches Priya's entry; "the Sharma one" matches both Sharma entries`.
  - `clarification expires after 10 minutes`.
  - `a new confirmation replaces a pending clarification`.
  - `resolveChoice accepts "2", "the second", and option words`.
- [ ] **Step 2:** Run; it fails. **Step 3:** Implement. **Step 4:** Passes.
- [ ] **Step 5:** Commit `feat(conversation): digest references and clarification state`.

### Task 4: Actions on numbered items

**Files:** Create `src/conversation/item-actions.ts`; modify `src/commands/commands.ts` (export `labelAction`, `logUndo` helpers as needed) and `src/ask/answer.ts`. Test `tests/conversation/item-actions.test.ts`.

**Interfaces:**
- `executeItemAction(deps: CommandDeps & { now: number }, ref: DigestRef, numbers: number[], verb: ItemVerb): Promise<string>`.
- `labelAction(label: string, targetKind: ItemKind): ItemKind | 'close' | null` follows spec §8.4:
  - a kind named positively → that kind;
  - spam, ignore, junk or irrelevant → `'close'`;
  - a negated kind equal to `targetKind` → `'close'`;
  - urgent, not urgent, or anything else → `null` (learn only).
  - Examples: "isn't a request, it's a lead" → `'lead'`; "not a lead" on a request → `null`.
- `answerQuestion(deps, question, opts?: { scopeChatIds?: string[]; sourceMessageIds?: string[]; context?: string })`:
  - Scoped sources are added first: the item source messages plus `messagesAfter(…, 3)`.
  - `context` is passed into the intent and answer prompts as "The owner is replying to this earlier message of yours: …".
  - Behaviour is unchanged when there are no options.
- Behaviour:
  - **show:** the original message, as `${sender} · ${when}` then the text or media note. Then up to 3 later messages from that chat, then a wa.me link for individual chats, or `Group: "<name>" — open it in WhatsApp` for groups.
  - **done:** close each open item with closedBy `command`. If `Date.now() - ref.sentAt > 24h` and the reference wasn't quoted, `stash()` a confirmation that quotes the items instead.
  - **label:** add a labelled example (label `request, not a lead` for "not a lead" on a request) and apply `labelAction`.
  - **question:** `answerQuestion` scoped to the items' chats and sources.
  - Several numbers share one undo entry.
  - Out-of-range numbers: `"That digest only has items 1–N."`. Already closed: `"2 was already closed."`. Nothing changes in either case.

- [ ] **Step 1: Failing tests:**
  - `show returns original message, follow-ups and wa.me link`.
  - `show for a group names the group`.
  - `"1 and 3 are done" closes both and one undo reopens both`.
  - `done on a digest older than 24h asks for confirmation quoting the item`.
  - `out-of-range and already-closed items are explained, not acted on`.
  - `labelAction`: "not urgent" → null and the item stays open; "not a lead" on a lead → close; "not a lead" on a request → null with example label "request, not a lead"; "isn't a request, it's a lead" → lead.
  - `question on item 2 is answered from that chat`.
- [ ] **Step 2:** Run; it fails. **Step 3:** Implement. Remove the old over-eager `labelAction` and update the existing correction tests to the new semantics. **Step 4:** Passes.
- [ ] **Step 5:** Commit `feat(conversation): act on numbered digest items`.

### Task 5: Understand step and plain-English feedback

**Files:** Create `src/conversation/understand.ts` and `src/conversation/feedback.ts`; add prompts in `src/llm/prompts.ts`. Tests `tests/conversation/understand.test.ts` and `tests/conversation/feedback.test.ts`.

**Interfaces:**
- `understand(llm, profile, text, ctx: { ref: DigestRef | null; quotedText: string | null }): Promise<Understanding>`. It makes one `llm.json` call with size `'understand'` and priority `'ask'`.
  - `Understanding = { kind: 'question'|'items'|'feedback'|'setting'|'persona'|'digest'|'help'|'unclear'; items: number[]; verb?: 'show'|'done'|'label'|'question'; label?: string; sinceHours?: number; alternatives: string[] }`.
  - The schema is lenient: `.catch()` defaults, numbers coerced from strings, invalid enums → `'unclear'`.
  - `LlmFormatError` → `{ kind: 'unclear', items: [], alternatives: [] }`. Transport errors are rethrown.
- The prompt includes:
  - the numbered entry lines of `ref`, cut to 1500 chars;
  - the quoted text, cut to 1000 chars;
  - profile context;
  - 8 few-shot examples covering each kind, including "the Priya one is a genuine lead" → items, "Gupta's payment messages are always urgent" → feedback, "send me last 2 days" → digest 48, and "make it shorter" → setting.
- `learnFeedback(deps: CommandDeps & { now: number }, text: string): Promise<string>`:
  - One `llm.json` call (size `'understand'`) returning `{ rules: string[] (≤3, each ≤ 200 chars), mute: string[], digest: { maxLength?: 'short'|'medium'|'long'; times?: string[] }, examples: { excerpt: string; label: string }[] }`.
  - Apply it with the existing helpers: `addRule`, mute resolution as in `executeCommand`'s mute, `set_digest` validation (invalid times are dropped and mentioned), and `addExample`. Log one undo entry.
  - Reply `Got it — <plain-English list of changes>. Say "undo" to take it back.` If nothing was usable, return `null` so the caller can ask for clarification.

- [ ] **Step 1: Failing tests** (FakeLlm):
  - `sloppy understand JSON is accepted`.
  - `format error → unclear`.
  - `prompt contains numbered entries and quoted text, JSON-quoted`.
  - `feedback adds a rule and replies with what changed; undo removes it`.
  - `feedback "keep it shorter" sets maxLength short`.
  - `feedback with nothing usable returns null`.
- [ ] **Step 2:** Run; it fails. **Step 3:** Implement. **Step 4:** Passes.
- [ ] **Step 5:** Commit `feat(conversation): understand step and plain-English feedback`.

### Task 6: Orchestrator, help, router wiring

**Files:** Create `src/conversation/handle.ts` and `src/conversation/help.ts`; modify `src/wa/router.ts`, `src/app.ts`, `src/commands/commands.ts` (soften replies). Tests `tests/conversation/handle.test.ts`; update `tests/wa/router.test.ts` and `tests/app.test.ts`.

**Interfaces:**
- `ConversationDeps = CommandDeps & { now: () => number; lastDigestText: () => string | null }`. `CommandDeps` already has `db, llm, wa, profilePath, getProfile, setProfile, runDigestNow, onDigestSettingsChanged`. `answerQuestion` is called directly with `{ db, llm, profile: getProfile(), now }`.
- `handleOwnerMessage(deps: ConversationDeps, m: NormalizedMessage): Promise<string>` returns the reply, or `''` when the action already sent its own output (a digest). Order:
  1. Read `pendingClarification`. If `matchShortcut` gives `choose`, or `resolveChoice` matches, run that option's action.
  2. Otherwise, a shortcut runs its action.
  3. Otherwise, `ref = currentDigestRef(db, m.quotedId)`, then `understand(...)`.
  4. Dispatch by kind:
     - `items` with no numbers but descriptive text → `matchEntriesByText`. One match → act; several → `askClarification` listing them.
     - `setting` → `parseCommand(llm, text, quotedText ?? last digest text)`. If it gives `not_a_command`, ask for clarification; otherwise `executeCommand`.
     - `feedback` → `learnFeedback`; on `null`, ask for clarification.
     - `persona` → `mergePersona` (Task 7).
     - `question` → `answerQuestion` with `context = quotedText`.
     - `unclear` → `askClarification` with up to 3 options built from `alternatives`, falling back to `[ask a question about your chats, give feedback/teach me, change a setting]`, plus the line `Or say "help" for examples.`
  5. After a second clarification in a row (within 10 minutes), append `HELP_TEXT`.
- `HELP_TEXT`: about 10 short lines with examples covering questions, numbered items, feedback, digest periods, settings and undo.
- Router: `RouterDeps` replaces `parseCommand`, `executeCommand` and `answerQuestion` with `converse: (m: NormalizedMessage) => Promise<string>`. Onboarding, echo, dedupe and the error replies stay as they are.
- Soften the rigid replies in `executeCommand`: the invalid-times reply becomes `I couldn't read those times — try something like "digest at 9am and 7pm".`, and similar plain wording elsewhere. No "invalid", no "command".

- [ ] **Step 1: Failing tests:**
  - `"digest for last 2 days" runs a 48h digest without any LLM call`.
  - `swipe-reply "what did they ask?" to a digest with one quoted item answers about that item`.
  - `"the Priya one is a genuine lead" relabels Priya's item`.
  - `unclear message asks a numbered clarification; replying "1" runs option 1`.
  - `unrelated message while clarification pending is handled normally`.
  - `second clarification in a row includes help text`.
  - `shortcuts work with failing LLM; understand failure gives model-down reply`. The router's `describeFailure` gives `MODEL_DOWN_REPLY`.
- [ ] **Step 2:** Run; it fails. **Step 3:** Implement and wire it in `app.ts`. **Step 4:** Full suite and tsc pass.
- [ ] **Step 5:** Commit `feat(conversation): plain-English orchestrator with clarifying questions and help`.

### Task 7: Persona-based onboarding

**Files:** Create `src/onboarding/persona.ts` and `deployments/_template/persona.md`; modify `src/app.ts`, `src/wa/router.ts` (which onboarding runs), `src/onboarding/interview.ts` (export `applyGroups`/group listing helpers) and `src/llm/prompts.ts`. Test `tests/onboarding/persona.test.ts`.

**Interfaces:**
- `expandPersona(llm, persona: string): Promise<PersonaPatch>`. Three focused `llm.json` calls (size `'understand'`, priority `'ask'`), each with a lenient schema and a safe default on format errors:
  1. `{about, lead, urgent, ignore}`
  2. `{rules: string[] (≤10), digest: {times?, maxLength?, tone?}}`
  3. `{people: {name, phone, label: 'client'|'team'|'vip'|'family'}[]}`

  `PersonaPatch` is the union of those fields. Every string is sanitised: names ≤ 60, text ≤ 500, phones "+digits".
- `applyPersona(p: Profile, persona: string, patch: PersonaPatch): Profile`. It keeps learned examples and rules added by the owner, replaces persona-derived fields, and stores `persona` verbatim (≤ 8000 chars).
- `personaSummary(p: Profile): string` is a plain-English "Here's how I understand you" section:
  - business;
  - what counts as a lead and as urgent;
  - what is ignored;
  - digest times and length;
  - clients and team, with `(number missing)` where the phone is empty;
  - and finally: "Tell me anything to change, or say 'looks good'."
- `createPersonaOnboarding(deps: InterviewDeps & { personaPath: string })` returns `{ start(); onAnswer(text): Promise<'continue'|'done'> }`, driven by `profile.personaStage`:
  - `start()`: if the persona file exists and isn't empty → expand, apply, send the summary, stage `confirm`. Otherwise send `Tell me about yourself and how you use WhatsApp — your work, your clients, what's urgent for you, what you'd like me to ignore. Write as much as you like.` and set stage `need_persona`. The privacy line goes in the first message.
  - `need_persona` → expand the answer, then go to `confirm` as above.
  - `confirm`: "looks good", "yes" or "correct" → send the numbered group list and the question "Which groups should I track (up to 15), and for which client? e.g. "3 Sharma website, 5 Gupta SEO" — or "skip"", stage `groups`. Any other text → re-expand `persona + "\nCorrections from the owner: " + text`, apply, re-send the summary.
  - `groups` → `applyGroups` (from interview.ts), then finish: `onboarding:'done'`, stage `done`, send `All set. I'm in trial mode — just talk to me normally, and say "help" any time.`
- `mergePersona(deps, text): Promise<string>` handles later additions: re-expand `persona + "\n" + text`, apply, log one undo entry (restore the previous about/definitions/digest/persona; remove added rules and people), and reply with a short list of changes.
- Selecting the flow: when `onboarding === 'pending'` and (`onboardingStep === 0` or `personaStage !== 'none'`), use the persona onboarding. Otherwise, an interview already in progress finishes the old way.
- The template `persona.md` has commented guidance and an example (no real numbers).

- [ ] **Step 1: Failing tests:**
  - `persona file → summary sent, stage confirm`.
  - `no file → asks for self-description, then summary`.
  - `"looks good" → group list, then "3 Sharma website" tracks the group and finishes`.
  - `corrections re-expand and re-send summary`.
  - `thin persona yields valid profile and asks follow-up` (the summary shows the missing fields).
  - `in-progress old interview (step 3) continues the old flow`.
  - `mergePersona adds rules and undo restores previous fields`.
- [ ] **Step 2:** Run; it fails. **Step 3:** Implement. **Step 4:** Full suite and tsc pass.
- [ ] **Step 5:** Commit `feat(onboarding): persona-based setup and later persona additions`.

### Task 8: README and operator docs

**Files:** Modify `README.md`, `deployments/_template/.env.example`, `scripts/new-person.sh` (copy `persona.md` from the template).

- README:
  - Replace "What you can say" with plain-English examples: numbered items, swipe-reply, feedback, digest periods (hours and days), help.
  - Add "Setting up someone new with a persona" (write `deployments/<name>/persona.md` before the first start; what to include).
  - Add `LLM_MODEL_UNDERSTAND` to the model table: the 3B model on 8 GB; on a 16 GB VPS, `qwen2.5:7b-instruct-q4_K_M` for `LLM_MODEL_LARGE` and `LLM_MODEL_UNDERSTAND`, at about 15–40 s per reply.
- `.env.example`: a commented `LLM_MODEL_UNDERSTAND`.
- Verify: `bash scripts/new-person.sh test-x Asia/Kolkata` creates `deployments/test-x/persona.md`. Remove the test folder and its override entry afterwards.
- Commit `docs: plain-English usage and persona setup`.
