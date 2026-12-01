# Natural conversation, numbered digest items, persona setup — Design

Date: 2026-12-01
Status: Draft for owner review
Builds on: `2026-11-30-whatsapp-agent-design.md` (all its constraints still hold)

## 1. Intent

The owner tested the assistant on their own WhatsApp and found it too command-driven:

- "Digest for last 2 days" produced a reply about digest *times*. The small model misread the
  message, and the assistant answered with a rigid validation reply.
- Feedback and corrections are written in ordinary English, not as commands.
- When a digest lists something, there is no easy way to act on that specific item.
- Replying to a digest (WhatsApp swipe-reply, or typing right after it) to ask about an item, or to
  correct it, isn't understood.

**Why:** the owner will roll this out to friends and family, many with little technical knowledge.
If the owner, who built it, finds it hard, they will give up on it. The assistant must understand
context, act on plain English, and ask a simple question when unsure. It must never answer with a
default or validation reply.

The owner also wants setup to start from a written **persona**. The operator describes the person
(role, habits, how they use WhatsApp, what matters to them), the assistant expands that into the
initial profile, and the person refines it later in conversation.

## 2. Constraints

- **Hardware:** the owner's Mac has 8 GB RAM. Only the small model (`qwen2.5:3b-instruct-q4_K_M`,
  configurable) can be used for everything. Design for a small model: short, focused prompts, small
  JSON shapes, few-shot examples, and deterministic handling wherever possible.
- **Latency:** a typical reply should take under about 10 seconds. Shortcuts must be instant (no
  LLM call).
- All constraints from the base design still apply: sends go only to the owner's self-chat, no
  content leaves the machine, one deployment per person, and learning stays visible and undoable.

## 3. Goals

### G1. Numbered digest items
- Every actionable line in a digest gets a number, continuous across sections: items in *Waiting on
  you*, *New leads*, *Replies you were expecting* and *Gone stale*, plus media lines. Example:
  `1. *Sharma · SEO group* — asked for the keyword report  _(2d ago)_`.
- The mapping (digest id, number → item id or message id) is stored, so references still work after
  a restart and for older digests.

### G2. Knowing which item the owner means
A message can refer to digest items:
- by number: "2", "#2", "item 2", "the 2nd one", "2 and 3";
- by quoting: a WhatsApp swipe-reply to one of the assistant's messages. The quoted text arrives in
  the message's `contextInfo.quotedMessage`; use it when the quoted id is an agent-sent message;
- by description: "the Priya one", "the invoice one", matched against that digest's item lines.

Which digest counts: the quoted one if it's a swipe-reply to a digest, otherwise the most recent
digest. If a description matches more than one item, ask which one (see G4).

### G3. Acting on an item in plain English
For a referenced item:
- **show / details / "what did they ask"** → send the original message (sender, time, text or media
  note), up to 3 later messages from that chat, and a tap-to-open wa.me link for one-to-one chats.
  For groups, name the group, because WhatsApp has no link that opens a group chat.
- **done / handled / replied / sorted** → close the item (closed_by `command`), undoable.
- **reclassify:**
  - "it's a lead", "this is a request" → change the item's kind.
  - "not a lead" on a lead → close it.
  - "not a lead" on a request → only learn from it; the item stays.
  - "spam" / "ignore this" → close it.
  - "not urgent" / "urgent" → learn from it (example plus, where it generalises, a rule); don't
    close the item.

  Every reclassification is also learned as a labelled example, as today.
- **a question about the item** → answer it the way questions are answered today, scoped to that
  item's chat, with the item's source message and its follow-ups as sources.
- Several items at once ("1 and 3 are done") work.

### G4. Understanding pipeline: plain English, never rigid replies
1. **Shortcuts (no LLM), case-insensitive, tolerant of punctuation and filler:**
   - yes / no / cancel / undo;
   - help ("help", "what can you do");
   - a digest with a period: "digest", "digest now", "digest for today", "yesterday",
     "last N hours", "last N days", "this week", "since Monday". Hours are supported; at least
     1 hour, at most 30 days;
   - "list my groups"; "what have you learned";
   - item number plus a simple verb (done, show, not a lead, is a lead, urgent, not urgent);
   - a bare number reply while a clarifying question is pending.
2. **Understand step (small LLM, one call):**
   - Input: the message, the referenced digest's numbered item lines, and the quoted text if any.
   - Small JSON output: `{"kind":"question|item_action|feedback|setting|persona|unclear", "items":[n…], "action":"show|done|relabel|learn|question", "label":"…", "text":"…"}`.
   - Settings (digest times/length, mute, tag, track group, pause/resume, end trial) are then parsed
     with the existing command schema. That keeps today's command handlers.
3. **Clarify instead of failing.** When the understand step returns `unclear`, its JSON is
   unusable, or a handler would reject the input (e.g. an invalid time), the assistant asks one
   short question with numbered options built from the likeliest readings. Example: "Did you mean
   1) a digest for the last 2 days, or 2) change your digest times?" The owner answers "1" or in
   words. A pending clarification expires after 10 minutes.
4. **Replies are plain English.** No validation-style messages. After learning something, say what
   was learned: "Got it — I'll treat payment messages from Gupta as urgent. Say 'undo' to take it
   back."

### G5. Learning from plain-English feedback (no LLM conflict check; see §8)
General statements ("Gupta's payment messages are always urgent", "I don't care about the society
group", "keep it shorter") become one or more of:
- a rule, rewritten by the LLM as one short sentence;
- a mute;
- a digest setting;
- a labelled example.

The reply states exactly what changed, and the change can be undone. If a statement conflicts with
an existing rule, say so and replace the old rule after a "yes".

### G6. Persona-based setup
- **Input:** `deployments/<name>/persona.md`, written by the operator before the first start, in
  free text. Without that file, the first message asks the person to describe themselves and how
  they use WhatsApp, and treats the answer as the persona.
- **Expansion:** the small LLM expands the persona into profile fields: about; lead, urgent and
  ignore definitions; up to 10 rules; digest times, length and tone; named clients and team members
  with phone numbers if given. It uses a few focused calls rather than one big call. The operator's
  text is kept verbatim in the profile (`persona`), and the expansion is what the person confirms.
- **Confirmation:** the assistant sends a short "Here's how I understand you" summary in plain
  English. It then asks only what's missing: which groups to track (with the numbered list), and
  clients' numbers if names came without them. The person corrects anything in plain English.
  Onboarding ends when they say it looks right, or after the group step.
- **Later additions:** "here's more about me: …", or pasting a longer description, is merged into
  the profile, with a summary of what changed. Undoable.
- **Migration:** this replaces the 9-question interview for new deployments. Profiles that are
  already `done` are unaffected.

### G7. Help
"help" sends a short list of examples in plain English, covering asking, acting on numbered items,
feedback and settings. It's also offered after two clarifying questions in a row.

## 4. Non-goals
- No bigger model on this Mac, and no model fine-tuning.
- No deep links into group chats (WhatsApp doesn't offer them).
- No web interface.
- No guaranteed support for languages other than English. Hinglish may partly work through the
  model but isn't tested.

## 5. Anti-goals
- Acting on the wrong item without telling the owner. A destructive item action with an ambiguous
  reference must ask first.
- Clarifying questions for messages a shortcut understands.
- A reply that is a validation error or a "command not recognised" message.
- Rules piling up unseen: every learned change is announced, listed under "what have you learned",
  and removable.
- Slower replies for common cases. Shortcuts must cover the frequent phrasings.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Use the 7B model for understanding | More accurate, but doesn't fit next to macOS and Docker in 8 GB. Rejected. |
| **B (chosen)** | **Instant shortcuts, a small-model "understand" step with a small schema and digest context, existing command parsing for settings, and clarifying questions when unsure** | Works on 8 GB. Common cases are instant and reliable. Uncommon ones may take one clarifying turn. |
| C | Fine-tune a small model on the owner's phrasing | Heavy, needs training data and tooling, and breaks "learning you can see and undo". Rejected. |

The owner's requirements (plain English, context, ask when unsure, persona) point to B, and the
8 GB constraint rules out A.

## 7. Models per machine
- The model the understand step uses is set in `.env` (`LLM_MODEL_UNDERSTAND`, default: the small
  model).
- On the 8 GB Mac, every role uses the 3B model.
- On a VPS with 16 GB or more, the understand step, answers and digests can use the 7B model on the
  CPU. That's more accurate, at roughly 15–40 seconds per reply.
- Shortcuts stay instant everywhere.

## 8. Settled by the designer (owner to check)
1. **Digest identity.** Every sent chunk's message id is recorded against its digest, so a
   swipe-reply to any chunk resolves to the whole digest. Numbers run across all chunks.
   "The most recent digest" means the last one the owner saw, including on-demand ones such as
   "digest for last 2 days". Numbers always belong to the digest they appeared in.
2. **A number without a quote** refers to the most recent digest.
   - If that digest is more than 24 hours old, a destructive action (done, close) asks for
     confirmation and quotes the item.
   - If the item is no longer open, say so: "2 was already closed".
   - "Show" never needs confirmation.
3. **One pending question at a time.** A new clarification or confirmation replaces the old one.
   While a clarification is pending, a bare number answers it. Otherwise a bare number refers to a
   digest item. "yes" answers whichever question is pending.
4. **"Not a lead" on a request** learns the example with the label "request, not a lead".
   "Urgent" / "not urgent" learn the example with that label, plus a rule when the owner states it
   generally ("…always urgent").
5. **Undo is one step per message.** "1 and 3 are done", or a persona merge, undo together.
6. **No automatic rule-conflict detection.** It would cost an extra LLM call on every piece of
   feedback. Instead, rules are listed and numbered so the owner can remove one.
7. **Persona migration.**
   - The profile gains an optional `persona` text field, defaulting to empty. No version bump.
   - An interview already in progress (onboarding pending, step above 0) finishes the old way.
   - A new deployment, or one still at step 0, uses the persona flow.
8. **Media lines** are numbered when shown, which is still only for client and tracked chats.

## 9. Left to the builder
- Exact shortcut patterns and the few-shot examples in prompts.
- How the numbered mapping is stored (table shape), and how media lines are numbered.
- Wording of replies, in the style set above.
- How persona expansion is split into calls.
