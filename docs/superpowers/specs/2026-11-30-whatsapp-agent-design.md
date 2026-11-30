# Private WhatsApp Assistant — Design

Date: 2026-11-30
Status: Draft for owner review

## 1. Intent

A private assistant that sits on one person's own WhatsApp number as a linked
device. It tracks business loose ends, sends scheduled digests, and answers
questions about that person's chats. It acts like NotebookLM, with WhatsApp as
the notebook. All processing, model calls included, happens on a server the
operator controls. Message content never goes to a third-party API.

**Why:** the owner uses WhatsApp for business (clients, proposals, leads), and
things slip. Typical questions the owner wants answered:

- "Has client X responded on the proposal?"
- "Does client Y need any information I missed?"
- "Any new leads looking for appointments?"

These questions, and what counts as a client, lead or urgent item, differ from
person to person. So each deployment starts from that person's own context and
keeps learning from their corrections.

**First user:** the owner, on their real daily-use number. Later, friends and
family get their own separate deployments on the same server, each set up for
that person's priorities.

## 2. Goals

1. **One deployment = one person.** Each person gets their own container, their
   own WhatsApp session, their own database and their own profile. No shared
   database, no tenant IDs, and no shared prompt context.
2. **Open-items tracking.** Every incoming text message is classified once, when
   it arrives: request/question aimed at the owner, lead/appointment enquiry,
   reply to something the owner sent, or other. An item closes when the owner
   replies from their phone, or when the owner closes it by command.
3. **Scheduled digests** go to the owner's own "Message yourself" chat at the
   times set in their profile. Order:
   1. Waiting on you: open requests from clients and VIPs, oldest first
   2. New leads
   3. Replies you were expecting: responses to things the owner sent
   4. Short summary of everything else (muted chats left out)
4. **Ask anything** in the self-chat. Answers draw on the structured open items
   and on semantic search over the stored messages. Each answer names the chat,
   the sender and the date it came from, plus a wa.me link for individual chats.
5. **Initial context.** On first run, the agent interviews the owner in the
   self-chat and writes a profile from the answers. The profile can also be
   hand-written before deploying.
6. **Learning from corrections.** Corrections in plain language in the self-chat
   become stored rules or labelled examples, and every later prompt includes
   them. The owner can list them and remove them.
7. **Trial period.** The deployment starts in trial mode: everything works, every
   digest is marked as a trial, and corrections are encouraged. The owner turns
   it off by command.
8. **Media is noted, not read.** For image, voice, video or document messages,
   store the type, sender, time and caption text. Digests and answers mention
   them with a pointer to the chat ("sent a PDF at 3:42 PM — open chat").
9. **Easy to set up again.** Adding a person means: copy a template folder, edit
   the profile/env, `docker compose up`, scan the QR code.

## 3. Non-goals

- No replies to anyone other than the owner's own self-chat. No auto-replies,
  no outreach.
- No speech-to-text, OCR or document parsing.
- No multi-tenant control panel, web UI or shared admin console (for now).
- No model fine-tuning. "Learning" means a growing profile the model reads with
  every prompt.
- No use of the official WhatsApp Cloud API.

## 4. Anti-goals (failure even if it "works")

- Any message content leaving the server: cloud LLM fallback, telemetry,
  external embedding APIs.
- The agent sending a message to any chat other than the owner's self-chat.
- One person's data or profile reaching another person's deployment.
- Behaviour that looks like spam to WhatsApp: bulk sends, sends to other people,
  a high message rate.
- "Learning" the owner can't see or undo.
- Confident answers with no source. Every factual answer must cite its messages,
  or say it found nothing.

## 5. Constraints

- **Host:** a GoDaddy **VPS** (not shared hosting), Linux, Docker. Most likely
  CPU only. Target: at least 8 GB RAM, ideally 16 GB, enough for one shared
  Ollama plus several small per-person containers.
- **Model:** Ollama on the same VPS. A small instruct model (3–8B, picked by
  available RAM) plus a local embedding model. Digest generation may take 1–2
  minutes on CPU, which is acceptable. Answering a question should take well
  under a minute.
- **WhatsApp library:** Baileys (`@whiskeysockets/baileys`), unofficial. The
  owner accepts the restriction risk on their real number. The design keeps
  outbound traffic to the self-chat only, to keep that risk low.
- **History:** whatever WhatsApp's history sync sends when the device is first
  linked (usually recent months, text only), plus everything received from then
  on. Importing older history is out of scope for v1. An "Export chat" importer
  is a possible later addition.
- **Data at rest:** the SQLite database and the Baileys auth folder live in a
  per-person Docker volume. The volume should sit on an encrypted disk/volume,
  or the app encrypts the auth state. See section 9.
- **Contacts:** Baileys does not reliably expose the phone's saved contact
  names. Client and VIP names come from the profile, keyed by phone number. A
  sender's own WhatsApp display name is the fallback.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | OpenWA gateway + separate agent service + Ollama | Most parts. OpenWA's strengths (multi-session keys, send pacing, warm-up) are for bulk sending, which this never does. Repo maturity unverified. |
| **B (chosen)** | **One Node/TypeScript service per person, using Baileys directly, SQLite, one shared Ollama** | Fewest parts. About 50–100 MB RAM per person. Clean isolation: one container and one DB file each. |
| C | Same as B, with whatsapp-web.js (headless Chromium) | Looks more like a real browser, but needs 300–500 MB RAM per person, which competes with Ollama on a CPU VPS. Little benefit when the only sends are to self. |

The owner picked **B**. The WhatsApp connection sits behind a small internal
interface, so swapping to C later only touches that layer.

## 7. Architecture

```
GoDaddy VPS (Docker)
├── ollama               (shared; chat model + embedding model; not exposed publicly)
├── agent-<owner>        (Node/TS container)
│     ├── wa/            Baileys connection, auth state, self-chat I/O
│     ├── ingest/        normalize → store → classify → embed
│     ├── items/         open-items tracker (open/close logic)
│     ├── digest/        scheduler + digest builder
│     ├── ask/           Q&A: items lookup + vector search + answer
│     ├── profile/       profile load/save, onboarding interview, corrections
│     └── data volume:   auth/, agent.db (SQLite + sqlite-vec), profile.yaml
├── agent-<friend1>      (same image, own volume, own profile)
└── ...
```

Each agent container reaches Ollama over an internal Docker network only.
Ollama is not published on a public port, and no agent exposes an inbound port.

### 7.1 Data model (SQLite, per person)

- `chats`: chat_id, type (individual/group), display name, tracked flag, client + purpose (for groups), label from profile
  (client/lead/vip/family/muted/other)
- `messages`: id (WhatsApp message key, used to drop duplicates), chat_id,
  sender_jid, from_me, timestamp, text, media_type, media_caption,
  quoted_message_id
- `message_embeddings`: message_id, vector (sqlite-vec)
- `items`: id, chat_id, source_message_id, kind
  (request / lead / expected_reply), summary, status (open/closed),
  opened_at, closed_at, closed_by (owner_reply / command / auto_expire)
- `expectations`: outbound owner messages that look like they expect a reply
  (e.g. a sent proposal), so an incoming answer can be matched to them
- `corrections`: id, created_at, raw text, parsed type (rule/example), payload,
  active
- `digests`: id, sent_at, period_start, period_end, trial flag, content

### 7.2 Profile (`profile.yaml`, per person)

- About me: business, role, how I use WhatsApp
- People: list of {name, phone, label (client/lead/vip/team/family), notes}
- Tracked groups (max 15): list of {group, client, purpose}
- What counts as: a lead, urgent, ignorable
- Muted chats/groups
- Digest: times (local timezone), maximum length, tone, sections on/off
- Learned rules: written by the corrections flow, can also be edited by hand
- Labelled examples: message excerpt → correct classification
- Trial mode: on/off

Every classification, digest and answer prompt includes the relevant parts of
the profile, with rules and a capped number of the most relevant examples.

### 7.3 Flows

**Ingest:** Baileys message event → skip if muted, status/broadcast, or already
stored → store → if it has text and isn't from the owner: classify (with profile
context) into items → embed. If it is from the owner: check whether it answers an
open item in that chat (close it), and whether it creates an expectation.
Classification runs in a small in-process queue so bursts don't overload Ollama.

**Closing items:** an owner reply in the same chat after an item opened counts as
a candidate. The model judges whether it actually addresses the item. The owner
can also close items by command ("done with Ramesh"). Items older than a
profile-set limit expire to "stale" and are listed separately rather than lost.

**Digest:** cron at the profile times → collect open items, new leads, matched
expectations and other activity since the last digest → model writes the summary
sections → send to the self-chat (split into several messages if needed).

**Ask:** a self-chat message that isn't a command → model decides the intent
(open-items lookup vs. free search) → pull the matching items and the top-k
messages by vector search, filtered by contact/time when the question names
them → answer with citations. If nothing relevant is found, say so.

**Self-chat commands** (natural language; the model maps them to actions, and
confirms in one line before changing anything):
corrections ("that's not a lead"), labelling ("tag +91… as client Ramesh"), mute,
digest time/length changes, "show what you've learned", "forget rule N",
"digest now", "end trial", "pause"/"resume".

**Onboarding:** first run with no profile, or `onboarding: pending` → ask about
8–10 questions one at a time in the self-chat → write profile.yaml → confirm the
summary with the owner.

The agent tells its own messages apart from the owner's typing in the self-chat
by tracking the IDs of messages it sent, so it never answers itself.

### 7.4 Group chats (owner decision)

Business happens mostly in groups. Each client has about 3 groups by purpose
(website, SEO, updates, …), and there are several such clients. The owner's
friends who will get deployments have similar setups.

- **Tracked groups:** up to **15 per person**, listed in the profile. Each one
  maps to a client and a purpose, e.g.
  `{group: "Sharma – SEO", client: "Sharma Traders", purpose: "seo"}`. Every
  message in a tracked group is classified, just like a one-to-one chat.
- **Client view spans chats:** "has client X responded?" looks at X's one-to-one
  chat **and** all of X's tracked groups. Digest items show the purpose
  ("Sharma · SEO group: asked for keyword report, no reply yet").
- **Who closes an item in a group:** the owner, or anyone the profile labels
  `team` (the owner's staff in those groups). *Designer's call.*
- **Untracked groups:** stored and searchable. They only create items when the
  owner is @mentioned or one of the owner's messages is replied to.
- **Choosing groups:** during onboarding, and later with "list my groups" →
  numbered list → "track 3 as Sharma SEO" / "untrack 5".
- **Load control** (several people × 15 busy groups on a CPU VPS):
  1. a cheap pre-filter skips acknowledgements, emoji-only messages, stickers
     and very short chatter before any LLM call;
  2. tracked-group messages are classified in **batches per group** (a burst is
     collected for ~2 minutes and classified in one call), not one by one;
  3. one queue shared across deployments, with priority: owner questions >
     digests > classification > history backfill.
  The builder should measure throughput on the VPS. The design assumes 16 GB
  RAM and may use a smaller (~3B) model for classification and the larger one
  for digests and answers.

### 7.5 Operator access to friends' data (designer's call — owner to confirm)

The operator runs the server, so they can technically read every deployment's
data. Encryption at rest protects against disk theft and the host, not against
the operator. Setup for each new person includes a plain statement of this,
which the person accepts before linking.

### 7.6 Decisions settled after review (designer's calls — owner to check)

- **Initial history sync:** all synced text is stored and embedded (searchable).
  Only the last **14 days** (configurable) is classified into items and
  expectations. Backfill runs at low priority after onboarding starts, and the
  first digest says "catching up on history" until it finishes.
- **Pause** stops digests and proactive messages only. Ingest continues, so
  there are no gaps.
- **Deleted for everyone:** the stored text, its embedding and any item summary
  built from it are removed. **Edits** update the text and the embedding. No
  time-based purge in v1.
- **Command confirmation:** destructive changes ("forget rule N", mute, end
  trial, close all) wait for a "yes" (pending for 10 minutes, then dropped).
  Additive changes (tag a contact, add a rule/example) apply right away and are
  announced with "reply 'undo' to revert".

## 8. Deployment & setup for a new person

1. `cp -r deployments/_template deployments/<name>`; set the name, timezone and
   model in `.env`. Optionally pre-fill `profile.yaml`.
2. `docker compose up -d agent-<name>` (a compose file, or a generated override,
   per person).
3. `docker compose logs -f agent-<name>` shows a QR code. The person scans it from
   WhatsApp → Linked devices.
4. Onboarding interview starts in their self-chat. Trial mode is on by default.

A script (`scripts/new-person.sh`) wraps steps 1–2.

## 9. Left to the builder

- Exact Ollama models, chosen by measured RAM and speed on the VPS (start with a
  ~7B instruct model at 4-bit and `nomic-embed-text`; fall back to ~3B).
- Prompt wording, the JSON schemas for classification output, and few-shot
  selection.
- Encryption approach for data at rest (encrypted volume vs. app-level).
  Document the choice.
- Reconnect/backoff handling for Baileys, and alerting when a session is logged
  out (e.g. a log line, plus a self-chat message once it is back).
- Backup approach for each person's volume.
- Test strategy: unit tests on classification/items logic with a fake LLM, and a
  replay harness that feeds recorded message fixtures through ingest and digest.
- A local dev mode that runs the whole stack on a laptop before the VPS exists.
