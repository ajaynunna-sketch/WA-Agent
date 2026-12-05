# WhatsApp Assistant (one per person)

A private assistant that reads your business WhatsApp chats and tells you what needs your attention. It runs on a computer you control. It talks to you only in your own "Message yourself" chat.

Setting this up for someone else? Follow the [onboarding guide](docs/ONBOARDING.md).

## What it does

- Watches the client groups and chats you choose (up to 15 groups).
- Finds requests, leads, and replies you are waiting for.
- Sends you a digest twice a day (default 08:30 and 20:30) in "Message yourself".
- Answers questions about your chats, with sources. Example: "has Acme responded on the proposal?"
- Learns from your corrections. Example: "that's not a lead".
- Understands plain English. Every digest item has a number you can reply to.

Each person gets their own copy, their own folder and their own database. Nothing is shared between people.

## Privacy

> Everything stays on this server. The person who runs the server can technically access it.

More detail:

- No message leaves the server. There is no cloud AI, no tracking and no outside embedding service.
- The AI model (Ollama) can only be reached through a small AI connector (called llm-proxy) on a private Docker network. No service opens a port to the outside.
- Media (photos, voice notes, files) is never downloaded. Only the type, caption, sender and time are stored.
- The app never sends a message to anyone except your own "Message yourself" chat.
- Linked devices on WhatsApp automatically send content-free delivery receipts (not read receipts). That is a WhatsApp behaviour, not something this app adds.

## Warning: WhatsApp can restrict your number

This app links to WhatsApp as a "linked device", like WhatsApp Web. WhatsApp does not officially support third-party apps. In rare cases WhatsApp may restrict or ban a number that uses one. Use a number you can live without risk on, and expect that this can happen. The app only reads, and writes only to your own chat, which keeps the risk low but not zero.

## Choose your path

| | Mac (start here) | VPS (later) |
|---|---|---|
| Where the AI runs | Ollama installed on the Mac (uses the Apple GPU) | Ollama in a Docker container |
| Compose files | `docker-compose.yml` + `docker-compose.mac.yml` + `docker-compose.override.yml` | `docker-compose.yml` + `docker-compose.override.yml` |

### How much memory do I need?

The assistant uses three model settings in each person's `.env` file: `LLM_MODEL_LARGE` (writes digests and answers), `LLM_MODEL_SMALL` (quick sorting) and `LLM_MODEL_UNDERSTAND` (works out what you mean). If you leave `LLM_MODEL_UNDERSTAND` alone, it uses the small model.

| Computer | Setting |
|---|---|
| Mac with 8 GB | Use the 3B model for everything: set `LLM_MODEL_LARGE` and `LLM_MODEL_UNDERSTAND` to `qwen2.5:3b-instruct-q4_K_M` (see step 4 of the Mac guide). It is slower and less accurate. |
| Mac with 16 GB or more | Use the defaults. |
| VPS with 16 GB | Set `LLM_MODEL_LARGE` and `LLM_MODEL_UNDERSTAND` to `qwen2.5:7b-instruct-q4_K_M`. Expect about 15 to 40 seconds per reply. |

For a VPS, use a GoDaddy **VPS** (not shared hosting), 16 GB RAM or more, with Docker installed.

## Mac guide (step by step)

You will need: a Mac, a phone with WhatsApp, and about 10 GB of free disk space.

### 1. Install the tools

1. Install Docker Desktop from docker.com. Open it once and wait until it says it is running.
2. Install Ollama from ollama.com. Open it once. It stays in the menu bar.
3. Get this project onto your Mac. Pick **one** option.

**Option A (easiest): download a ZIP.**

1. Open github.com in your browser and sign in. Open the project page: github.com/ajaynunna-sketch/WA-Agent (it is private, so you must be signed in with an account that has access).
2. Click the branch menu (it says `main`) and choose `feat/core`. Then click the green **Code** button, then **Download ZIP**.
3. Open your Downloads folder, double-click the ZIP to unzip it, and move the folder to your home folder. Rename it to `WA-Agent`.

**Option B: GitHub Desktop.** Install GitHub Desktop, sign in, choose File, then Clone repository, find `WA-Agent` and choose `~/WA-Agent` as the folder.

4. Open Terminal. Press Command-Space, type `Terminal`, press Enter.
5. Go into the project folder:

```bash
cd ~/WA-Agent
```

**Every command in this guide is run from this folder.** If you close Terminal, open it again and run the `cd` command first.

Docker Desktop memory: open Docker Desktop, then Settings, then Resources, and give it at least 4 GB of memory. Click Apply.

### 2. Download the AI models

Make sure Ollama is running first (its icon is in the menu bar at the top of the screen). These three downloads are big (about 7 GB in total). Do this once. Each command downloads one model.

```bash
ollama pull qwen2.5:7b-instruct-q4_K_M
```

```bash
ollama pull qwen2.5:3b-instruct-q4_K_M
```

```bash
ollama pull nomic-embed-text
```

On an 8 GB Mac you can skip the first one.

### 3. Add yourself

Replace `owner` with your first name in lowercase (letters, digits and dashes only). Replace the time zone if needed.

```bash
bash scripts/new-person.sh owner Asia/Kolkata
```

### 4. Pick the model size (8 GB Macs only)

Open `deployments/owner/.env` in TextEdit. Remove the `#` at the start of these two lines:

```
LLM_MODEL_LARGE=qwen2.5:3b-instruct-q4_K_M
LLM_MODEL_UNDERSTAND=qwen2.5:3b-instruct-q4_K_M
```

Save the file. Skip this step if you have 16 GB or more.

#### Make it faster on 8 GB

By default Ollama unloads a model after 5 minutes, so the next message waits while it loads again. These settings keep both models (the chat model and the one that understands your wording) loaded for 30 minutes. Paste each command into Terminal and press Enter:

```bash
launchctl setenv OLLAMA_KEEP_ALIVE 30m
```

```bash
launchctl setenv OLLAMA_MAX_LOADED_MODELS 2
```

```bash
launchctl setenv OLLAMA_NUM_PARALLEL 1
```

Then quit Ollama (click its menu bar icon, then **Quit Ollama**) and open it again. To check, send the assistant a message, then run:

```bash
ollama ps
```

You should see the models listed, with about "30 minutes from now" under UNTIL. These settings go away when the Mac restarts; run the three commands again after a restart.

### 5. Start the assistant

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d --build llm-proxy agent-owner
```

Ollama must be running (menu bar icon) before you run this. The first build takes a few minutes.

### 6. Link WhatsApp

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml logs -f agent-owner
```

A QR code appears in the Terminal. On your phone open WhatsApp, then Settings, then Linked devices, then Link a device. Scan the QR code. Press Control-C to stop watching the logs. The assistant keeps running.

### 7. Finish setup in WhatsApp

Open "Message yourself". The assistant sends a short summary of how it understands you. Say "looks good" or tell it what to change. Then pick your client groups. If you wrote a `persona.md` file first, the summary comes from that file. If not, the assistant asks you to describe yourself in your own words. Then work through the First run checklist below.

### Stop and start

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml stop
```

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d
```

Your Mac must be awake and Docker Desktop and Ollama must be running for the assistant to work. In System Settings, stop the Mac from sleeping while on power.

## VPS guide (later)

1. Get a GoDaddy VPS with 16 GB RAM or more. Install Docker and Docker Compose.
2. Turn on disk encryption (see Encryption at rest).
3. Put this project on the server and start the AI and the AI connector:

```bash
docker compose -f docker-compose.yml up -d ollama llm-proxy
```

4. Download the models inside the Ollama container:

```bash
docker compose exec ollama ollama pull qwen2.5:7b-instruct-q4_K_M
```

```bash
docker compose exec ollama ollama pull qwen2.5:3b-instruct-q4_K_M
```

```bash
docker compose exec ollama ollama pull nomic-embed-text
```

5. Add a person and start them. Use the Mac steps 3, 6 and 7, but leave out `-f docker-compose.mac.yml`. On a Linux server the script makes the person's folder writable by the container (user id 1000). If you are not root, it prints a `sudo chown -R 1000:1000 deployments/<name>` command. Run that command before starting the agent.

```bash
bash scripts/new-person.sh owner Asia/Kolkata
```

```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml up -d --build agent-owner
```

## Adding another person

Run the script again with a new name. It makes a new folder with its own login, database and profile.

```bash
bash scripts/new-person.sh priya Asia/Kolkata
```

Then start `agent-priya` and scan the QR code with that person's phone, as in the guides above. Never copy `auth/` from one person to another.

## Setting up someone new with a persona

You can tell the assistant who a person is before it starts. Do this for a friend or family member you set up. It saves them a lot of typing. The full step-by-step guide, with the questions to ask them, is [docs/ONBOARDING.md](docs/ONBOARDING.md).

1. Add the person (this makes their folder and a `persona.md` file in it):

```bash
bash scripts/new-person.sh priya Asia/Kolkata
```

2. Open `deployments/priya/persona.md` in TextEdit. Scroll down past the line that says `-->` and write your paragraphs after it. Anything between `<!--` and `-->` is ignored. Save it. Do this **before** the first start.
3. Start the assistant as in the guides above.

What to put in `persona.md`:

- What they do, and what a normal day on WhatsApp looks like.
- Names of clients and team. Add phone numbers with the country code if you have them.
- What counts as a lead (a new enquiry worth following up).
- What counts as urgent.
- What to ignore (forwards, greetings, family groups, promotions).
- When they want digests, and how long (short, medium or long).
- Any standing rules.

A short made-up example:

```
Meera runs Lotus Prints, a small printing shop with two staff, Arjun and Kavya.
Most orders come on WhatsApp from regular clients like Sunrise Cafe and Blue Door Bakery,
plus new shops asking for quotes. Those are leads. A slipping delivery date or a payment
problem is urgent. Ignore good-morning messages, forwards and the family group.
She would like a short digest at 9am and another at 7pm.
```

What the person sees on first start:

1. A short message: "Here's how I understand you", with a summary.
2. They reply "looks good", or tell the assistant what to change.
3. The assistant lists their groups. They pick which ones to track and for which client.
4. The assistant lists the people they chat with most ("Who's who"). They reply like `1 and 3 are team, 1 designer; 2 is a client`, or `skip`. Names in the persona without a number are matched to the phone's contacts when "who's who" runs: at this step, or whenever the person says `who's who`. Each match can be taken back with `undo`. They can also answer with names (`Ravi is my designer`), or `no` / `skip`; any other reply finishes setup with a hint to say "who's who" later.

If there is no `persona.md` (or you wrote nothing after the `-->` line), the assistant asks them to describe themselves in their first message. Then it follows the same steps.

## Talking to your assistant

Send these in "Message yourself". Use your own words. These are examples. If the assistant is not sure what you mean, it asks which one you mean. It sends "Did you mean" followed by numbered lines, like this:

```
Did you mean
1) the Priya invoice
2) the Priya website request
Reply with the number.
```

Reply with the number. Say "help" any time to see a short list.

When it is fairly sure but not certain, it checks with you first, like this:

```
I think you want to pause your digests — is that right?
```

Reply `yes` and it does it. It also remembers that your words mean that, so next time it just does it. Reply `no` and it asks what you would like instead. Say it another way, and it learns what you meant from that too. Anything that deletes or stops something (forgetting a rule, muting a chat, stopping tracking a group, closing several items) always waits for a plain `yes` first.

**Ask questions**

- `what did Sharma say about the invoice?`
- `has Acme responded on the proposal?`
- `is anyone asking for a time or an appointment this week?`
- `any missed calls in the last 2 days?` (answered instantly from your call log; the digest also has a 📞 *Missed calls* section). Only calls missed after this update are recorded.
- Answers come with a Sources block.

**Act on digest items**

Every item in a digest has a number.

- `2` shows item 2 in full.
- `1 and 3 are done` closes items 1 and 3.
- `4 is a lead` / `2 is urgent` / `5 is spam` labels an item. Spam is closed; `5 is not spam` only teaches it.
- `the Priya one is urgent` works too. Describe the item in your own words. If it can't tell which item you mean, it asks for the number.
- Swipe-reply to a digest message to ask about that item.

Digests have sections such as *Waiting on you*, *New leads*, *Replies you were expecting*, *Other requests*, *Everything else* and *Gone stale*. *Other requests* shows the newest few (5, 10 or 20, by digest length); ask `other requests` to see them all.

**Teach it**

- `Gupta's payment messages are always urgent`
- `I don't care about the society group`
- `that's not a lead` (it learns, and closes the matching item)
- `what have you learned` lists your rules (`#4 ...`) and learned examples (`E3 ...`)
- `forget rule 4` / `forget example 3` (it asks for "yes" first)
- `here's more about me: …` adds to what it knows about you and your work (undoable)

**Digest periods (hours and days)**

- `digest` sends one now, covering everything since the last digest.
- `digest for today` / `digest this morning` / `digest for yesterday` / `digest since Monday` / `digest for this week`
- `digest last 6 hours` / `digest last 2 days` (1 hour up to 30 days)

**Settings**

- `digest at 9am and 7pm`
- `keep it shorter`
- `pause` / `resume` (digests stop and start; it still reads and stores messages)
- `list my groups`, then `track group 3 for Sharma` (or `track group 3 for Sharma, website`)
- `stop tracking 3`, `mute 5` / `unmute 5`
- `end trial` turns off trial mode (digests say "Trial digest" until you do)
- `Ravi and Suresh are my team, Ravi is my designer`, or `who's who` to tag people by number. See *Team, clients and roles by name*.

**Undo and help**

- `undo` takes back the last change (within 24 hours).
- `yes` / `no` answers a question. A question expires after 10 minutes.
- `help` shows what you can say.
- `thanks`, `ok` or 👍 needs no answer, so it sends none.

## Team, clients and roles by name

You do not need to type phone numbers. The assistant learns the names saved in your phone's contacts, and the WhatsApp names people use. This happens by itself. Saved names arrive a few minutes after you link WhatsApp — WhatsApp sends them only when a device is first linked. If your assistant was linked before this update, re-link it once to get them (see "Saved contact names" in "Upgrade notes"). Until then, "who's who" says: `I haven't seen any contact names yet — they arrive a few minutes after linking. Say "who's who" later.`

Send these in "Message yourself":

- `Ravi and Suresh are my team`
- `Ravi is my designer` (a role with no label counts as team; family words like `sister` or `amma` count as family; business roles like `supplier`, `vendor`, `partner`, `dealer`, `distributor`, `contractor`, `consultant` or `agency` count as other)
- `Sharma is a client`
- `Priya, Kiran and Anil are team`

It answers with `Tagged:`, one line per person with their saved name and number, and `Say "undo" to take it back.` One message is one undo, even when it tags several people.

**"Which Ravi?"** If a name matches more than one contact, it lists them (up to 5, best match first) and asks `Which Ravi?`. Reply with the number. If a name only matches the start of a saved name (`Ravi` and `Ravindra Kumar`), it asks `Did you mean Ravindra Kumar (…)?` instead of tagging; reply `yes`, or send the full name. If a name matches nobody, it says it could not find them in your contacts and asks for the number. It never makes up a number.

**Who's who.** Say `who's who` to see the people you chatted with most in the last 30 days (up to 20), numbered. People you already tagged show their tag, like `— team, designer`. Reply like this:

```
1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family
```

Or say `skip`. After your first answer, the list's numbers stay yours for 30 minutes; after that, numbers mean the digest again. `3 is not a lead` is always about the digest. The list is also the last step of first-time setup, after the groups.

**Where roles show.** Digests and answers name the person with their role, for example `Ravi (designer)`. "What did Ravi say" also finds his chat when WhatsApp hides his number.

**Undo.** `undo` takes back the last tagging, whether you did it by name or from the who's who list.

## Check how well it understands you

The assistant understands your messages by their meaning, not only by exact words. This check shows how well that works on your Mac, with your own AI model. It sends about 330 test messages (casual English with typos, Hinglish, Telugu and Tamil typed in English letters, and a few in Telugu, Tamil and Hindi script) and counts how many it understood. It does not touch your chats or send anything on WhatsApp. It takes a few minutes.

1. Make sure the assistant is running (Docker Desktop shows `llm-proxy` and your assistant as running) and Ollama is open.

2. Open Terminal and go to the folder:

```bash
cd ~/WA-Agent
```

3. Rebuild your assistant, so it has the check (use your own name instead of `owner`):

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml build agent-owner
```

4. Run the check:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml run --rm agent-owner node dist/eval-intents.js
```

5. To keep the full results in a file, add `--json /data/intent-eval-results.json`. The file appears in `deployments/owner/`:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml run --rm agent-owner node dist/eval-intents.js --json /data/intent-eval-results.json
```

**How to read the report**

- **Overall** is the share of test messages it understood. Above 85% is good. Under 70% means it will often ask "is that right?" or take the slower route.
- **Instant shortcut** is handled at once by fixed phrases. **Acted** means it was sure and acted. **Asked to check** means it would ask "I think you want to … — is that right?". **Fell through** means it would hand the message to the slower AI step, which still often gets it right, just more slowly.
- **Acted on the wrong thing** should be 0 or close to it. This is the number that matters most.
- **Command-like questions** are questions that look like commands ("who called the meeting?"). They should be answered as questions, not acted on.
- **By language** shows each language. `te`, `ta` and `hi` are typed in English letters. "(native script)" means Telugu, Tamil or Hindi letters.
- **Worst misses** lists the messages it got most wrong: what was meant, what it picked, how sure it was (score, 0 to 1) and how far ahead of the next choice it was (margin).

**If Telugu, Tamil or native-script scores are low**

The default model that reads meaning (`nomic-embed-text`) mostly knows English. A multilingual model, `bge-m3`, understands Telugu, Tamil and Hindi much better. You can try it in this check without changing anything else:

```bash
ollama pull bge-m3
```

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml run --rm -e EMBED_MODEL=bge-m3 agent-owner node dist/eval-intents.js
```

If it scores clearly better, tell us. We will make it a separate setting for understanding your messages. Do not put `EMBED_MODEL=bge-m3` in your `.env` file yourself: the same setting is used for searching your stored chats, and those were stored with the old model.

For developers, with Node and Ollama on the Mac (no Docker needed; it talks to Ollama directly):

```bash
LLM_PROXY_URL=http://localhost:11434 npm run eval:intents
```

## If it stops

The assistant watches itself:
- Every 5 minutes it checks that WhatsApp still answers (no message is sent). If not, it reconnects on its own.
- If it keeps failing to read your own messages (the encrypted link with your phone is out of step), it first reconnects. If that doesn't help, it sends you "⚠️ I can't read your messages right now … please re-link me" with the steps below (exit code 2).
- Every morning at 08:00 it sends "✅ All good — connected to WhatsApp. N messages in the last 24 hours. Last digest: …". **If that message doesn't arrive, something is wrong** — check below. To change the time, add `HEARTBEAT_TIME=07:30` to `deployments/<your name>/.env`; `HEARTBEAT_TIME=off` turns it off. Restart the assistant after changing it.

Check what happened:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml logs --tail 100 agent-owner
```

Docker restarts the agent up to 5 times when it stops with an error. This includes exit codes 2 and 3 below. After the fifth time it stays stopped. Look at the exit code first:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml ps -a
```

Then find your case:

- **Exit code 2: WhatsApp logged this device out.** You removed the linked device, or WhatsApp did. Delete the login folder `deployments/owner/auth`, start the agent again, and scan the QR code.

```bash
rm -r deployments/owner/auth
```

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d agent-owner
```

- **Exit code 3: another copy is using this WhatsApp link, or WhatsApp could not use this session.** Make sure the same person is not running on another computer or under another name. Stop the other copy. The agent also stops with code 3 if the link reports a device mismatch, or if it fails to connect 10 times in a row without ever connecting since it started. In those cases, do the same steps as for exit code 2.

Network problems (Wi-Fi changes, the Mac going to sleep, a router restart) do not stop the agent. WhatsApp reports them as a "bad session" error (code 500), but the agent just reconnects, waiting up to a minute between tries. You do not need to re-link for them.
- **The assistant's messages show "Waiting for this message" on your phone.** Your phone could not decrypt them. This happened with older versions of the agent on accounts WhatsApp has moved to its new "LID" addressing. Update the agent and re-link once, as described in "Upgrade notes" below.
- **Exit code 1: a fatal error.** Read the last lines of the logs. A common cause is that the AI connector (llm-proxy) or Ollama is not running.
- **`open ...: operation not permitted` in Terminal (Mac).** Terminal needs access to your files. Open System Settings, then Privacy & Security, then Full Disk Access, and turn on Terminal. Quit Terminal, open it again and repeat the command.

### Upgrade notes

**Upgrading: the first message can be slow.** After an update, the assistant learns its list of example phrases again when it starts. This can take up to a minute. Messages you send during that minute are still answered, just more slowly. After that it is quick again.

**WhatsApp library 7 (Baileys 7.0.0-rc14).** This update changes how the agent stores the WhatsApp login: it now also keeps WhatsApp's "LID" address mappings, which fix the "Waiting for this message" problem. A login saved by the old version was made without them, so after updating, start from a fresh login once for each person:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml stop agent-owner
rm -r deployments/owner/auth
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d --build agent-owner
```

Then, on the phone, remove the old "Linked device" entry for the assistant (WhatsApp > Settings > Linked devices), and scan the new QR code from the logs. Only `auth/` is deleted: the database, profile and digests stay. Do the same for every person (`deployments/<name>/auth`, service `agent-<name>`).

**Saved contact names (tagging people by name).** WhatsApp sends the names saved in your phone's contacts only when a device is first linked, not when it reconnects. An assistant linked before this update has never received them, so `Ravi is my designer` and "who's who" only know the WhatsApp names people chose for themselves. To get the saved names, re-link once — the same steps as above: stop the service, delete `deployments/<name>/auth`, start it again, remove the old "Linked device" entry on the phone, and scan the new QR code. Settings, people you tagged and chat history are kept. If you already re-linked for WhatsApp library 7 after installing this update, you don't need to do it again.

## Updating to a new version

Your chats, login and settings live in `deployments/<your name>` and `docker-compose.override.yml`. You keep those. Everything else is replaced by the new download.

1. Open Docker Desktop. Under Containers, press Stop on the assistant (and `llm-proxy`, the AI connector).
2. In your browser, open the project page (see step 1 of the Mac guide), choose the `feat/core` branch, then **Code**, then **Download ZIP**. It lands in your Downloads folder.
3. Open Finder. Move your old `WA-Agent` folder to your Desktop and rename it `WA-Agent-old`.
4. Double-click the new ZIP so it unzips. Move the new folder to your home folder and rename it `WA-Agent`.
5. Copy these two things from `WA-Agent-old` into the new `WA-Agent`. They hold your chats, WhatsApp login and settings: the `deployments/<your name>` folder (for example `deployments/owner`) and the file `docker-compose.override.yml`. Everything else comes from the new download. Keep `WA-Agent-old` until you have checked that it works.

   If you prefer Terminal, these two commands do the copying (use your own name instead of `owner`):

```bash
cp -R ~/Desktop/WA-Agent-old/deployments/owner ~/WA-Agent/deployments/
```

```bash
cp ~/Desktop/WA-Agent-old/docker-compose.override.yml ~/WA-Agent/
```

6. Open Terminal, go to the folder, and rebuild:

```bash
cd ~/WA-Agent
```

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d --build llm-proxy agent-owner
```

Use `agent-<name>` for each person you run.

## Encryption at rest

The folder `deployments/` holds your chats and your WhatsApp login. Encrypt the disk it lives on.

- **Mac:** turn on FileVault (System Settings, Privacy & Security, FileVault).
- **VPS:** use an encrypted volume (LUKS) for the folder that holds `deployments/`. Ask your provider how to do this.

This protects you if a disk or laptop is stolen, or if someone gets at the host while it is powered off. It does not protect against the person who runs the server. That person can still read everything while it runs.

## Keep personal data private

`docker-compose.override.yml` and the `deployments/` folder hold personal data (names, phone numbers, chats, WhatsApp logins). Never commit them to GitHub and never share them.

## Backups

Back up each person's database and profile, and your `docker-compose.override.yml`. Do not copy `auth/` to another person.

```bash
sqlite3 deployments/owner/agent.db ".backup 'owner-agent-backup.db'"
```

```bash
cp deployments/owner/profile.yaml owner-profile-backup.yaml
```

Keep backups on an encrypted disk. The `auth/` folder is the WhatsApp login. Copying it to another person, or running two copies with it, will log you out (see exit code 3). If you lose it, you simply scan the QR code again.

## Local development

For developers. You need Node 22 and Ollama running on your machine.

```bash
npm ci
```

Terminal 1, the AI connector (llm-proxy; it talks to the local Ollama at `http://localhost:11434` by setting `OLLAMA_URL`):

```bash
OLLAMA_URL=http://localhost:11434 PORT=11435 npm run proxy
```

Terminal 2, the agent (data goes into `./dev-data`):

```bash
mkdir -p dev-data && DATA_DIR=./dev-data LLM_PROXY_URL=http://localhost:11435 npm run dev
```

Tests and builds:

```bash
npx vitest run
```

```bash
npm run build && npm run build:proxy
```

## First run checklist

Tick these off after your first setup. Use "Message yourself" and a second phone or a friend as the test contact.

- [ ] AI works. On the Mac, run this. It should print a greeting:

```bash
ollama run qwen2.5:3b-instruct-q4_K_M "Say hello"
```

  Check the three models are downloaded:

```bash
ollama list
```

  You should see the three models. (On a VPS: `docker compose exec ollama ollama list`.) A test message through the AI connector returns text, for example a reply to "digest" or a question.
- [ ] Added yourself with `bash scripts/new-person.sh owner Asia/Kolkata`, started `agent-owner`, saw the QR code and linked it.
- [ ] The summary ("Here's how I understand you") arrived in "Message yourself". If you wrote a `persona.md`, it matches that file. You said "looks good" and tracked at least 2 client groups.
- [ ] A few minutes after linking, "who's who" lists your contacts by name. You sent `1 is a client` (or a name such as `Ravi is my designer`), got `Tagged:`, and `undo` took it back.
- [ ] A test contact sent "Can you share the SEO report?" in a tracked group. Within about 3 minutes, "digest" lists it under *Waiting on you*.
- [ ] You replied to it from your phone. The next "digest" no longer lists it.
- [ ] The digest items have numbers. You sent one number (like `2`) and got that item. You sent `1 is done` and it closed.
- [ ] You asked "has <client> responded on the proposal?" and the answer has a Sources block.
- [ ] You sent "that's not a lead" after a digest and got "Done ... undo". "show what you've learned" lists it as an example (`E1 ...`), and "forget example 1" then "yes" removes it.
- [ ] You checked your phone's chat list: no message was sent to anyone except yourself.
