# Contacts by Name + Who's Who Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner assigns team members, roles, clients and family by the names saved in their phone ("Ravi and Suresh are my team, Ravi is my designer"), or from a numbered "who's who" list, without typing phone numbers.

**Architecture:**
- **Capture names.** The WhatsApp adapter forwards contact names to the pipeline as a new `contacts` event, which stores them in a `contacts` table:
  - saved address-book names (Baileys `contacts.upsert` / `contacts.update`, and the `contacts` and individual `chats` of a history sync);
  - people's own WhatsApp names (`pushName` on messages).
- **Assign by name or number.** A pure matcher finds contacts by name. The `tag` intent with no phone number becomes an `assign` action:
  - one match is tagged;
  - several matches ask "Which Ravi?" with numbered options;
  - no match asks for the number.
- **Who's who.** A numbered list of the 20 most active contacts can be answered by numbers ("1 and 3 are team, 1 designer"). It is shown during onboarding (a new step after groups) and on request ("who's who").
- **Show roles.** People get an optional `role` and `lid`. `labelFor` matches LIDs, so group senders addressed by LID are recognised, and roles appear in digests and answers.

**Tech Stack:** Node 22, TypeScript ESM strict, vitest, zod 4, better-sqlite3, Baileys 7.0.0-rc14.

**Spec:** the owner's request in this conversation (2026-12-05) and the approved design reply: "1. It learns your contact names automatically, 2. You assign people by name, in plain English, 3. A 'who's who' step during setup, 4. Roles get used everywhere". Base constraints: `docs/superpowers/specs/2026-12-01-natural-conversation-design.md`.

## Global Constraints
- **Sending:** the only WhatsApp send stays `sendToSelf`. No message content or contact data leaves the machine.
- **Code rules:**
  - All SQL lives in `src/db/repo.ts`. Migrations are appended only (this adds migration 8, index 7).
  - Untrusted text is JSON-quoted in prompts.
  - One undo entry per owner message.
  - Replies are plain English, with no validation-style errors.
- **Names are never invented.** A tag made from a contact uses that contact's phone (`+<digits>`) and/or LID. A person with neither is only stored when the owner gives a number.
- **Phones:** contacts with no phone (LID only) are allowed. They show as "number not shared".
- **Upserts never clear data.** A contact upsert only fills or overwrites non-empty fields. An empty name never replaces a stored one, and a push name never replaces a saved name (they are separate columns).
- **Exclusions:** the owner's own JIDs and groups (`@g.us`), broadcast (`status@broadcast`, `@broadcast`) and newsletter (`@newsletter`) ids are never stored as contacts.
- **Matching:**
  - case-insensitive, punctuation-insensitive and diacritic-insensitive;
  - a query shorter than 2 letters matches nothing;
  - at most 5 candidates, ranked by score, then saved name over push name, then most messages in the last 30 days.
- **Who's who list:** at most 20 entries, from activity in the last 30 days. People the owner has already tagged are shown with their tag ("— team, designer").
- **Label words:** client, lead, vip, team, family (plus existing muted/other).
  - Family role words (brother, sister, wife, husband, mom, mother, dad, father, amma, nanna, appa, papa, mummy, son, daughter, bhai, akka, anna, didi, chelli, thambi) imply `family`.
  - Any other role word with no label word implies `team` (designer, developer, seo, accountant, manager, ...).

## Review Focus
1. **Two contacts with the same first name** ("Ravi Kumar", "Ravi Supplier") and the owner says "Ravi is my designer": it must ask "Which Ravi?", never pick one. *(Task 4 test `ambiguous name asks which one`.)*
2. **The same person stored twice** (a PN row and a LID row from different events) must appear once in matches and in the who's-who list. *(Task 3 test `dedupes PN and LID rows of one person`.)*
3. **A digest is more recent than the who's-who list** and the owner says "2 is a lead": it refers to digest item 2, not person 2. The reverse holds when the list is newer. *(Task 5 test `numbers go to whichever list was shown last`.)*
4. **A sender in a tracked group addressed only by LID** who was tagged from a contact with a LID: the digest must show their name and role, and classify must treat them as team. *(Task 1 test `labelFor matches lid`.)*
5. **A contacts sync arriving before or during onboarding** must not break the persona/groups flow. Who's who must still work when the contacts table is empty: it says so and finishes setup. *(Task 5 test `empty contacts skips who's who`.)*

---

### Task 1: Contacts table, profile fields, labelFor by LID and role

**Files:**
- Modify: `src/db/schema.ts` (append migration), `src/db/repo.ts`, `src/profile/profile.ts`
- Test: `tests/db/contacts.test.ts` (new), `tests/profile/profile.test.ts`

**Interfaces:**
- Produces:
  - `export interface ContactInfo { id: string; phoneJid: string | null; lid: string | null; savedName: string | null; pushName: string | null }` in `src/types.ts`
  - `upsertContacts(db: Db, rows: readonly ContactInfo[], at: number): void`
  - `listContactRows(db: Db): ContactRow[]`, where `ContactRow = ContactInfo & { updatedAt: number }`
  - `contactActivity(db: Db, since: number): { id: string; count: number }[]`: message counts per sender JID (not fromMe), plus per individual chat id, since `since`, excluding groups as ids
  - Profile person gets `lid?: string` and `role?: string`
  - `labelFor(p, jidOrPhone)` returns `{ name: string; label: string; role?: string } | null`

- [ ] **Step 1: Write failing tests**
  - `tests/db/contacts.test.ts`:
    - `upsert merges without clearing`: insert `{id:'911@s.whatsapp.net', phoneJid:'911@s.whatsapp.net', lid:null, savedName:'Ravi Kumar', pushName:null}`, then upsert the same id with `{savedName:null, pushName:'Ravi K', lid:'55@lid'}`. The row then has savedName 'Ravi Kumar', pushName 'Ravi K', lid '55@lid'.
    - `skips groups, broadcast, newsletter, empty ids`: those rows are not stored.
    - `contactActivity counts messages since`: two messages from one sender in the window and one before it give `count 2`.
  - `tests/profile/profile.test.ts`:
    - `labelFor matches lid`: person `{name:'Ravi', phone:'', label:'team', lid:'55@lid', role:'designer'}`. `labelFor(p,'55@lid')` returns `{name:'Ravi', label:'team', role:'designer'}`, and `labelFor(p,'66@lid')` returns null.
    - The existing phone tests still pass.
- [ ] **Step 2: Run** `npx vitest run tests/db/contacts.test.ts tests/profile/profile.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**
  - Migration: `CREATE TABLE contacts (id TEXT PRIMARY KEY, phone_jid TEXT, lid TEXT, saved_name TEXT, push_name TEXT, updated_at INTEGER NOT NULL); CREATE INDEX idx_contacts_phone ON contacts(phone_jid); CREATE INDEX idx_contacts_lid ON contacts(lid);`
  - Upsert uses `INSERT … ON CONFLICT(id) DO UPDATE SET col = COALESCE(NULLIF(excluded.col,''), col)`. Bare JIDs are stored (device suffix stripped with `bareJid` from `src/ingest/normalize.ts`).
  - `labelFor` checks `x.lid === bareJid(jidOrPhone)` before the existing LID early return.
- [ ] **Step 4: Run** the same tests plus `npx vitest run`. Expected: PASS (all).
- [ ] **Step 5: Commit** `feat: contacts table and LID/role-aware labels`

### Task 2: Capture contact names from WhatsApp

**Files:**
- Modify: `src/ingest/normalize.ts` (WaEvent union), `src/wa/events.ts`, `src/wa/baileys.ts`, `src/ingest/pipeline.ts`
- Test: `tests/wa/events.test.ts`, `tests/ingest/pipeline.test.ts`

**Interfaces:**
- Consumes: `ContactInfo`, `upsertContacts` (Task 1).
- Produces:
  - `WaEvent` gains `{ kind: 'contacts'; contacts: ContactInfo[] }`.
  - `contactsFrom(list: readonly { id?: string | null; lid?: string | null; phoneNumber?: string | null; name?: string | null; notify?: string | null }[], own: OwnIds): ContactInfo[]` in `src/wa/events.ts`.
  - `handleHistorySet` also returns one `contacts` event when the history set has `contacts` (`ev.contacts`), or individual chats (`@s.whatsapp.net`/`@lid`) with a `name`. Those names count as saved names.

- [ ] **Step 1: Write failing tests**
  - `contactsFrom maps saved and own names`: `{id:'911@s.whatsapp.net', lid:'55@lid', name:'Ravi Kumar', notify:'Ravi'}` gives `{id:'911@s.whatsapp.net', phoneJid:'911@s.whatsapp.net', lid:'55@lid', savedName:'Ravi Kumar', pushName:'Ravi'}`.
  - `contactsFrom uses the LID id`: `{id:'55@lid', phoneNumber:'911@s.whatsapp.net'}` gives `phoneJid '911@s.whatsapp.net'`, `lid '55@lid'`.
  - The owner's own JIDs, groups and broadcast are dropped. Device suffixes are stripped.
  - `history set emits contacts from chats`: `chats:[{id:'912@s.whatsapp.net', name:'Sharma Clinic'}, {id:'1@g.us', name:'G'}]` gives one contacts event with savedName 'Sharma Clinic' only.
  - In the pipeline:
    - a `contacts` event stores rows;
    - a non-fromMe message with `senderName 'Priya'` stores pushName 'Priya' for its `senderJid`;
    - a fromMe message stores nothing.
- [ ] **Step 2: Run** `npx vitest run tests/wa/events.test.ts tests/ingest/pipeline.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**
  - In `baileys.ts` (inside the `own` guard), add `s.ev.on('contacts.upsert', cs => emit([{kind:'contacts', contacts: contactsFrom(cs, own)}]))` and the same for `contacts.update`. Skip emitting when the list is empty.
  - In the pipeline, `case 'contacts'`: `upsertContacts(db, e.contacts, now())`.
  - In `handleMessage`, upsert the push name for non-fromMe senders that are not groups.
- [ ] **Step 4: Run** the tests, then `npx vitest run` and `npx tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: capture saved and WhatsApp contact names`

### Task 3: Find contacts by name, top contacts, link persona people

**Files:**
- Create: `src/contacts/match.ts`
- Test: `tests/contacts/match.test.ts`

**Interfaces:**
- Consumes: `listContactRows`, `contactActivity` (Task 1), `Profile`.
- Produces:
  - `export interface Candidate { name: string; phone: string; lid: string | null; savedName: string | null; pushName: string | null; activity: number }`. `phone` is `+<digits>`, or `''` when unknown.
  - `findContacts(db: Db, query: string, now: number, limit = 5): Candidate[]`
  - `topContacts(db: Db, profile: Profile, now: number, limit = 20): Candidate[]`
  - `linkPeople(db: Db, profile: Profile, now: number): { profile: Profile; linked: { name: string; to: Candidate }[] }`. People with no phone and no LID whose name has exactly one score-3 (exact) match, or else exactly one candidate at all, get that phone and LID.
  - `candidateLine(c: Candidate): string` gives `Ravi Kumar (+91 98765 43210)`, or `Ravi Kumar (number not shared)`.

- [ ] **Step 1: Write failing tests**
  - `exact name ranks first`: contacts 'Ravi Kumar', 'Ravi Supplier', 'Kumar Ravi Shankar'. `findContacts('ravi kumar')[0].name === 'Ravi Kumar'`.
  - `first name returns all Ravis`: `findContacts('Ravi')` has 3 entries.
  - `diacritics and punctuation`: a saved name 'Dr. Rao' is matched by 'dr rao'.
  - `dedupes PN and LID rows of one person`: rows `911@s.whatsapp.net` (lid 55@lid, saved 'Ravi') and `55@lid` (phoneJid 911@…, push 'Ravi K') give one candidate with name 'Ravi' and phone '+911'.
  - `query under 2 letters matches nothing`.
  - `topContacts orders by activity and excludes own and muted`. It shows existing tags: `topContacts` keeps the order, and `whoLine`/`candidateLine` is used by Task 5.
  - `linkPeople links a unique match only`: persona person 'Sharma' (no phone) with a single contact 'Sharma Clinic' is linked; 'Ravi' with two Ravis is not.
- [ ] **Step 2: Run** `npx vitest run tests/contacts/match.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**
  - Normalise names: NFKD, strip marks, lowercase, replace non-letters/digits with space, collapse spaces.
  - Score:
    - 3: the normalised name equals the query;
    - 2: every query word is a prefix of a distinct name word;
    - 1: the name contains the query as a substring.
  - The display name is savedName, then pushName, then the phone.
  - Group rows into one person by shared phoneJid or lid.
- [ ] **Step 4: Run** the tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat: find contacts by name`

### Task 4: Assign people by name in plain English

**Files:**
- Create: `src/contacts/assign.ts`
- Modify:
  - `src/conversation/types.ts`: `OwnerAction` adds `{ t: 'assign'; people: { name: string; role?: string }[]; label: ContactLabelT | null }` and `{ t: 'tag_contact'; name: string; phone: string; lid: string | null; label: ContactLabelT; role?: string }`
  - `src/conversation/intent-params.ts`: `tag()` with no phone parses names and returns an `assign` action; the param schema and prompt gain `people[]`
  - `src/llm/prompts.ts`
  - `src/conversation/intent-bank.ts`: `tag` examples
  - `src/conversation/handle.ts`: runs both actions
  - `src/commands/commands.ts`: `tag` gets an optional `role`, and the undo `person` op is reused
- Test: `tests/contacts/assign.test.ts`, `tests/conversation/intent-params.test.ts`, `tests/conversation/handle.test.ts`

**Interfaces:**
- Consumes: `findContacts`, `candidateLine` (Task 3); `askClarification` (`src/conversation/clarify.ts`).
- Produces:
  - `parseAssignment(text: string): { people: { name: string; role?: string }[]; label: ContactLabelT | null } | null`. This is the deterministic parser. Supported forms:
    - "X and Y are my team"
    - "X, Y, Z are team"
    - "X is my designer"
    - "X is a client"
    - "X does SEO" (role 'SEO')
    - "tag X as client"
    - "X is my brother" (family, role 'brother')

    Several clauses can be joined by ";", "." or ", and": "Ravi is my designer and Suresh does SEO".
  - `assignPeople(deps: CommandDeps & { now: number }, a: { people: { name: string; role?: string }[]; label: ContactLabelT | null }): string`:
    1. Resolves each name.
    2. Tags all unique matches in ONE undo entry.
    3. If any name is ambiguous, asks "Which Ravi?" through `askClarification` for the first ambiguous one. The options are `tag_contact` actions (max 5).
    4. Names with no match are listed with the PHONE_Q-style hint.
  - `tagContact(deps, a): string` tags one resolved contact (undoable).

- [ ] **Step 1: Write failing tests**
  - `parseAssignment`:
    - "Ravi and Suresh are my team" gives two people, label team.
    - "Ravi is my designer" gives `{name:'Ravi', role:'designer'}`, label team.
    - "Sharma is a client" gives client.
    - "Lakshmi is my sister" gives family, role sister.
    - "Ravi is my designer and Suresh does SEO" gives two people with roles.
    - "is anyone asking for an appointment" gives null.
    - "2 is a lead" gives null (numbers are not names).
  - `assignPeople`:
    - `unique match tags with phone and lid`: the profile person gets `{name:'Ravi Kumar', phone:'+911', lid:'55@lid', label:'team', role:'designer'}`, and the reply contains `Ravi Kumar (+91` and `Say "undo"`.
    - `ambiguous name asks which one`: the reply starts with `Which Ravi?`, lists 2 options and stores a pending clarification. Answering `2` tags the second.
    - `unknown name asks for the number`: the reply contains `couldn't find` and the name.
    - `undo removes all people tagged by one message`.
  - In `handle.test.ts`:
    - "Ravi and Suresh are my team" with matching contacts is tagged without an `understand` call when the intent matches `tag`.
    - When the matcher returns null, the understand → setting path with `parseCommand` giving `{type:'tag', name:'Ravi', phone:'', label:'team'}` also resolves by name (phone empty → `assignPeople`).
- [ ] **Step 2: Run** `npx vitest run tests/contacts tests/conversation`. Expected: FAIL.
- [ ] **Step 3: Implement**
  - In intent-params `tag()`:
    - If there is a phone, keep the existing path and add the role parsed by `parseAssignment`.
    - Else, `parseAssignment(text)`. Fall back to the extraction LLM with schema `{people:[{name, role}], label}` when parsing returns null.
    - With people, return `{t:'assign', ...}`; with none, return `{needs: NAME_Q}`.
  - Command `tag` with an empty phone routes to `assignPeople` (in `executeCommand`, or in handle's `settingAction`; pick one and test it).
  - Add 10–15 `tag` bank examples without numbers, including te/ta/hi:
    - "ravi mana team"
    - "suresh hamara designer hai"
    - "priya en team"
  - The confirmation lists each person: `• Ravi Kumar (+91 98765 43210) — team, designer`.
- [ ] **Step 4: Run** the tests, then the full `npx vitest run` and `npx tsc --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: assign team, clients and roles by contact name`

### Task 5: Who's who list (onboarding step and on request)

**Files:**
- Create: `src/contacts/whos-who.ts`
- Modify:
  - `src/profile/profile.ts`: `personaStage` enum adds `'people'`
  - `src/onboarding/persona.ts`: after groups → `people` stage → finish
  - `src/conversation/intent-bank.ts`: new intent `whos_who`, with `describe: 'see who\'s who in your contacts'`, ≥20 examples incl. te/ta/hi
  - `src/conversation/intent-params.ts`
  - `src/conversation/handle.ts`
  - `src/conversation/help.ts`: one example line
- Test: `tests/contacts/whos-who.test.ts`, `tests/onboarding/persona.test.ts`, `tests/conversation/handle.test.ts`

**Interfaces:**
- Consumes: `topContacts`, `linkPeople`, `candidateLine` (Task 3); `tagContact` (Task 4); `insertPendingAction`/`latestPendingAction` (repo); `lastDigest` (repo).
- Produces:
  - `showWhosWho(deps: CommandDeps & { now: number }): string`:
    1. Runs `linkPeople` first and commits it, reporting "I matched: Sharma → Sharma Clinic (+91…)".
    2. Builds the numbered list (with existing tags shown) and the instruction line `Reply like: "1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family". Or say "skip".`
    3. Stores a pending action `{kind:'people_list', entries: Candidate[]}`.
    4. If there are no contacts, replies `I haven't seen any contact names yet — they arrive a few minutes after linking. Say "who's who" later.`
  - `parseWhoAnswer(text: string, max: number): { numbers: number[]; label: ContactLabelT | null; role?: string }[] | null`. This is deterministic and works per clause; numbers outside 1..max are invalid.
    - "1 and 3 are team, 1 designer, 3 SEO" gives [{1,3 team}, {1 role designer}, {3 role SEO}].
    - "2 is a client" gives [{2 client}].
  - `applyWhoAnswer(deps, text, now): string | null`. Returns null when there is no fresh people list, or the text has no assignment. Otherwise it tags in one undo entry and confirms each.
  - A role without a label for a number not otherwise labelled implies team (Global Constraints).

- [ ] **Step 1: Write failing tests**
  - `parseWhoAnswer`: the two examples above; "4 family" gives family; "skip" gives null; "what is 2" gives null.
  - `showWhosWho`:
    - `lists 20 most active, marks tagged`: an already-tagged person shows `— team, designer`.
    - `empty contacts skips who's who`.
  - `handle`:
    - `numbers go to whichever list was shown last`: with the who's-who list shown after a digest, "2 is a client" tags person 2. If a digest was sent after the list, it relabels digest item 2.
    - "who's who" and "show my contacts" show the list (intent or shortcut).
  - `persona onboarding`:
    - after groups are picked, the who's-who list is sent and the stage is `people`;
    - an answer tags the people and finishes;
    - "skip" finishes;
    - empty contacts finish straight after groups (`empty contacts skips who's who`).
- [ ] **Step 2: Run** `npx vitest run tests/contacts tests/onboarding tests/conversation/handle.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement**
  - The people list lives in `pending_actions` and stays valid for 24 hours, or until another pending question replaces it.
  - In `handle.ts`, try `applyWhoAnswer` right after the pending-clarification step, but only when the list's `createdAt` is later than `lastDigest(db)?.sentAt ?? 0`.
  - In onboarding, `finish()` is reached from `people` (and from groups when the list is empty). The existing group messages are unchanged.
  - The `people` stage resumes on restart: `start()` re-sends the list.
- [ ] **Step 4: Run** the tests, the full suite and tsc. Expected: PASS.
- [ ] **Step 5: Commit** `feat: who's who list to assign people by number`

### Task 6: Roles everywhere, persona summary, docs, eval phrases

**Files:**
- Modify:
  - `src/digest/build.ts` (sender label)
  - `src/ask/answer.ts` (sender label and person scope via LID)
  - `src/profile/context.ts` (role in the People lines)
  - `src/onboarding/persona.ts` `personaSummary`: names without numbers say `I'll match these to your contacts in a moment` instead of asking for numbers
  - `README.md`: new section "Team, clients and roles by name", plus who's who in "Talking to your assistant" and the first-run checklist
  - `tests/fixtures/intent-phrases.json`: +15 held-out `tag`/`whos_who` phrasings
- Test: `tests/digest/build.test.ts`, `tests/ask/answer.test.ts`, `tests/onboarding/persona.test.ts`

**Interfaces:**
- Consumes: `labelFor` with role (Task 1).
- Produces: `displayName(l: { name: string; role?: string }): string`, which returns `Ravi (designer)`, or just `Ravi` with no role. It is exported from `src/profile/profile.ts`.

- [ ] **Step 1: Write failing tests**
  - A digest line from a tagged team member with a role reads `Ravi (designer)`.
  - The answer sources use the same name.
  - Asking "what did Ravi say" scopes to Ravi's LID chat when the person only has a LID.
  - The persona summary for a team member without a number no longer asks for numbers.
- [ ] **Step 2: Run** the tests. Expected: FAIL.
- [ ] **Step 3: Implement**
  - Use `displayName` in each place.
  - `personIds` in `answer.ts` also includes the person's `lid`.
- [ ] **Step 4: Run** the full `npx vitest run`, `npx tsc --noEmit` and `npm run build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: show roles in digests and answers; docs`

### Task 7: Structured onboarding guide for a new user

The owner asked for this: "also include a structured onboarding guide for a new user".

**Files:**
- Create: `docs/ONBOARDING.md`
- Modify: `README.md` (link to it from the top and from "Setting up someone new with a persona"), `deployments/_template/persona.md` (point to the questionnaire)

**Interfaces:**
- Consumes: the commands and flows that exist after Tasks 1–6 (the real wording, checked against the code).

Content (plain English, for a non-technical operator; Mac commands, with the VPS/Mac mini differences noted inline). Sections, in order:
1. **Before you start (checklist):**
   - the person's phone with WhatsApp to hand;
   - 15 minutes;
   - what you need from them (questionnaire);
   - the privacy note to tell them (everything stays on this machine).
2. **Persona questionnaire:**
   - 10 short questions to ask the person: work, typical WhatsApp day, clients, team and roles, leads, urgent, ignore, digest times and length, standing rules, languages.
   - How to turn their answers into `persona.md`.
   - One filled example (fictional).
3. **Create their assistant:** `new-person.sh <name>`, the `.env` model lines for 8 GB vs 24 GB, writing `persona.md`, then start.
4. **Link WhatsApp:**
   - the QR code from the logs, Linked devices;
   - Control-C only closes the log view;
   - "never copy auth/ between people".
5. **First conversation, step by step**, with the exact messages they will see and what to reply:
   - privacy line and summary → "looks good" or corrections;
   - groups → "1 and 4 are Sharma, website";
   - who's who → "1 and 3 are team…".
6. **First day: things to try:** 8–10 example messages covering digest, questions, items, missed calls, tagging by name, "what have you learned", "undo" and "help".
7. **First week: teaching it:** corrections in plain English, the daily heartbeat, and the "is that right?" checks.
8. **Troubleshooting:** a short table (no reply, "Waiting for this message", slow first reply, QR not showing, permission error on Mac). It links to the README sections.
9. **Reset or remove a person:** stop, back up/move `deployments/<name>`, remove the `agent-<name>` block from `docker-compose.override.yml`, and unlink on the phone.

- [ ] **Step 1:** Write `docs/ONBOARDING.md` with the sections above. Every command and message wording is copied from the code or README as they now stand (grep to confirm each quoted reply).
- [ ] **Step 2:** Link it from `README.md` and from the template `persona.md` comment.
- [ ] **Step 3:** Run `npx vitest run` (the docs tests, if any, check README links) and check every relative link resolves: `grep -o '](\./[^)]*' docs/ONBOARDING.md README.md`, and `ls` each target.
- [ ] **Step 4: Commit** `docs: structured onboarding guide for a new user`
