# WhatsApp Assistant (one per person)

A private assistant that reads your business WhatsApp chats and tells you what needs your attention. It runs on a computer you control. It talks to you only in your own "Message yourself" chat.

## What it does

- Watches the client groups and chats you choose (up to 15 groups).
- Finds requests, leads, and replies you are waiting for.
- Sends you a digest twice a day (default 08:30 and 20:30) in "Message yourself".
- Answers questions about your chats, with sources. Example: "has Acme responded on the proposal?"
- Learns from your corrections. Example: "that's not a lead".

Each person gets their own copy, their own folder and their own database. Nothing is shared between people.

## Privacy

> Everything stays on this server. The person who runs the server can technically access it.

More detail:

- No message leaves the server. There is no cloud AI, no tracking and no outside embedding service.
- The AI model (Ollama) can only be reached through a small proxy on a private Docker network. No service opens a port to the outside.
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

| Computer | Setting |
|---|---|
| Mac with 8 GB | Use the small 3B model for everything (see step 4 of the Mac guide). It is slower and less accurate. |
| Mac with 16 GB or more | Use the defaults. |
| VPS | GoDaddy **VPS** (not shared hosting), 16 GB RAM or more recommended, Docker installed. |

## Mac guide (step by step)

You will need: a Mac, a phone with WhatsApp, and about 10 GB of free disk space.

### 1. Install the tools

1. Install Docker Desktop from docker.com. Open it once and wait until it says it is running.
2. Install Ollama from ollama.com. Open it once. It stays in the menu bar.
3. Get this project onto your Mac. Pick **one** option.

**Option A (easiest): download a ZIP.**

1. Open github.com in your browser and sign in. Open the project page: github.com/ajaynunna-sketch/WA-Agent (it is private, so you must be signed in with an account that has access).
2. Click the green **Code** button, then **Download ZIP**.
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

Open `deployments/owner/.env` in TextEdit. Remove the `#` at the start of this line:

```
LLM_MODEL_LARGE=qwen2.5:3b-instruct-q4_K_M
```

Save the file. Skip this step if you have 16 GB or more.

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

Open "Message yourself". The assistant asks you a few questions. Answer them and pick your client groups. Then work through the First run checklist below.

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
3. Put this project on the server and start the AI and proxy:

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

## What you can say to the assistant

Send these in "Message yourself". You can use your own words. These are examples.

| Say | What happens |
|---|---|
| `digest now` | Sends a digest right now, covering everything since the last digest. |
| `digest for last 2 days` / `digest for today` / `digest for this week` | Sends a digest for just that period (1–30 days). Every section, including *Waiting on you*, only shows things from that period. |
| `list my groups` | Shows your groups with numbers. |
| `track 3 as Acme, SEO work` | Starts tracking group 3 for client Acme. |
| `stop tracking 3` | Stops tracking group 3. |
| `mute 5` / `unmute 5` | Silences or restores a group, phone number or name. |
| `tag +91 98765 43210 Ravi as client` | Labels a contact: client, lead, vip, team, family, muted, other. |
| `that's not a lead` | Corrects the last digest. The assistant learns from it, and closes (or relabels) the matching item from that digest. If several items match, it asks which one. |
| `always treat invoices as requests` | Adds a standing rule. |
| `show what you've learned` | Lists your rules (`#4 …`) and learned examples (`E3 "…" → not a lead`). |
| `forget rule 4` | Removes rule #4 (asks for "yes" first). |
| `forget example 3` | Removes learned example E3 (asks for "yes" first). |
| `digest at 9am and 6pm, short` | Changes digest times and length. |
| `I replied to Acme` | Closes the open item for that client. |
| `end trial` | Turns off trial mode (digests start with "Trial digest" until you do). |
| `pause` / `resume` | Stops or restarts the scheduled digests. The agent still reads and stores new messages while paused, and still answers you in your self-chat. |
| `undo` | Reverts the last change (within 24 hours). |
| `yes` / `no` | Answers a confirmation. A confirmation expires after 10 minutes. |
| any question, like `has Acme responded on the proposal?` | Answers with a Sources block. |

## If it stops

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
- **Exit code 1: a fatal error.** Read the last lines of the logs. A common cause is that the llm-proxy or Ollama is not running.

### Upgrade notes

**WhatsApp library 7 (Baileys 7.0.0-rc14).** This update changes how the agent stores the WhatsApp login: it now also keeps WhatsApp's "LID" address mappings, which fix the "Waiting for this message" problem. A login saved by the old version was made without them, so after updating, start from a fresh login once for each person:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml stop agent-owner
rm -r deployments/owner/auth
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d --build agent-owner
```

Then, on the phone, remove the old "Linked device" entry for the assistant (WhatsApp > Settings > Linked devices), and scan the new QR code from the logs. Only `auth/` is deleted: the database, profile and digests stay. Do the same for every person (`deployments/<name>/auth`, service `agent-<name>`).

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

Terminal 1, the proxy (it talks to the local Ollama at `http://localhost:11434` by setting `OLLAMA_URL`):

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

  You should see the three models. (On a VPS: `docker compose exec ollama ollama list`.) A test message through the proxy returns text, for example a reply to "digest now" or a question.
- [ ] Added yourself with `bash scripts/new-person.sh owner Asia/Kolkata`, started `agent-owner`, saw the QR code and linked it.
- [ ] The setup questions arrived in "Message yourself". You finished them and tracked at least 2 client groups.
- [ ] A test contact sent "Can you share the SEO report?" in a tracked group. Within about 3 minutes, "digest now" lists it under *Waiting on you*.
- [ ] You replied to it from your phone. The next "digest now" no longer lists it.
- [ ] You asked "has <client> responded on the proposal?" and the answer has a Sources block.
- [ ] You sent "that's not a lead" after a digest and got "Done ... undo". "show what you've learned" lists it as an example (`E1 ...`), and "forget example 1" then "yes" removes it.
- [ ] You checked your phone's chat list: no message was sent to anyone except yourself.
