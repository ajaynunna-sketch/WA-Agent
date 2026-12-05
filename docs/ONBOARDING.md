# Onboarding guide: setting up the assistant for a new person

This guide is for you, the person who sets up the assistant for someone else (a friend, a family member or a small-business owner). You do not need to be technical. Follow the steps in order.

The first person is usually you, on a MacBook Air with 8 GB. Later you may move to a Mac mini with 24 GB. The few differences are marked in the text.

The commands below are run in Terminal, from the project folder. If you have not installed the tools yet, do steps 1 and 2 of the [Mac guide](../README.md#mac-guide-step-by-step) first. Then come back here.

In every command, replace `priya` with the new person's first name (lowercase, letters, digits and dashes only).

## 1. Before you start

Tick these off first.

- [ ] The person's phone is with you, with WhatsApp open and signed in.
- [ ] You have about 15 minutes.
- [ ] You have their answers to the 10 questions in section 2. Ask them in a chat or a call, and write the answers down.
- [ ] Docker Desktop and Ollama are running on the Mac (their icons show at the top of the screen).
- [ ] You told them about privacy. Say this in your own words:
  - Everything stays on this computer. No message goes to the cloud. There is no outside AI service.
  - The assistant only writes to their own "Message yourself" chat. It never messages anyone else.
  - It never downloads photos, voice notes or files. It keeps only the type, caption, sender and time.
  - The person who runs the computer (you) could technically open the stored data.
  - WhatsApp does not officially support apps like this. In rare cases it can restrict a number. See the warning in the [README](../README.md#warning-whatsapp-can-restrict-your-number).

## 2. The persona questionnaire

A "persona" is a short description of the person and how they use WhatsApp. The assistant reads it on first start and uses it to set itself up. It saves the person a lot of typing.

Ask these 10 questions. Short answers are fine.

1. What work do you do? (Business name, what you sell or do.)
2. What does a normal day on WhatsApp look like for you?
3. Who are your main clients or customers? (Names, and phone numbers with country code if you have them.)
4. Who is on your team, and what does each person do? (For example "Arjun does deliveries".)
5. What counts as a lead for you? (A new enquiry worth following up.)
6. What counts as urgent?
7. What should I ignore? (Forwards, greetings, family groups, promotions.)
8. When do you want your digests? (For example 9am and 7pm.)
9. How long should a digest be: short, medium or long?
10. Any standing rules, and which languages do your chats use? (For example "anything from Gupta about payment is urgent". Or "chats are in English and Hindi".)

### Turn the answers into persona.md

1. Add the person (this step is in section 3). It makes the file `deployments/priya/persona.md`.
2. Open that file in TextEdit.
3. Scroll down past the line that says `-->`. Anything between `<!--` and `-->` is ignored.
4. Write the answers as a few plain paragraphs after that line. Use the person's own words. Do not copy the question numbers.
5. Save the file. Do this **before** the first start.

You do not need to answer every question. Anything missing, the assistant will ask about later ("I'm still missing ...").

### One filled example (made up)

```
Meera runs Lotus Prints, a small printing shop with two staff, Arjun and Kavya.
Arjun does deliveries and Kavya does the design work. Most orders come on WhatsApp
from regular clients like Sunrise Cafe and Blue Door Bakery, plus new shops asking
for quotes. Those are leads. A slipping delivery date or a payment problem is urgent.
Ignore good-morning messages, forwards and the family group. She would like a short
digest at 9am and another at 7pm. Anything from Blue Door Bakery about payment is
urgent. Her chats are in English and Hindi.
```

## 3. Create their assistant

1. Make their folder. The second word is their time zone (the default is `Asia/Kolkata`):

```bash
bash scripts/new-person.sh priya Asia/Kolkata
```

2. Write `deployments/priya/persona.md` as described in section 2.
3. Choose the model size. Open `deployments/priya/.env` in TextEdit.
   - **MacBook Air with 8 GB:** remove the `#` at the start of these two lines, then save:

```
LLM_MODEL_LARGE=qwen2.5:3b-instruct-q4_K_M
LLM_MODEL_UNDERSTAND=qwen2.5:3b-instruct-q4_K_M
```

   - **Mac mini with 24 GB:** you can use the bigger model. Change the same two lines to `qwen2.5:7b-instruct-q4_K_M` (or larger), and make sure you ran `ollama pull` for it (see the [Mac guide](../README.md#2-download-the-ai-models)). If you leave the lines commented out, the defaults are used.
   - Optional: to change the time of the daily "all good" message, remove the `#` from `HEARTBEAT_TIME=08:00` and set your time. `HEARTBEAT_TIME=off` turns it off.

4. On an 8 GB Mac, keep the models loaded so replies are faster. See "Make it faster on 8 GB" in the [Mac guide](../README.md#make-it-faster-on-8-gb).
5. Start the assistant:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml up -d --build llm-proxy agent-priya
```

The first build takes a few minutes.

## 4. Link WhatsApp

1. Show the QR code:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml logs -f agent-priya
```

2. A QR code appears in Terminal. On the person's phone open WhatsApp, then Settings, then Linked devices, then Link a device. Scan the QR code.
3. Press Control-C. This only closes the log view. The assistant keeps running.
4. **Never copy the `auth/` folder from one person to another.** Each person must scan their own QR code.

## 5. First conversation, step by step

All of this happens in the person's "Message yourself" chat. Watch it with them. Wait for each message before you reply.

**Step 1. The privacy line, then the summary.** The first message starts with:

```
Everything stays on this server. The person who runs the server can technically access it.
```

Then it sends a summary built from `persona.md`. It looks like this:

```
Here's how I understand you:
• Your work: ...
• A lead is: ...
• Urgent: ...
• I'll ignore: ...
• Digests: at ..., ... length
• Clients: ...
• Team: ...
```

It ends with `Tell me anything to change, or say 'looks good'.` It may also say `I'm still missing ... — tell me if you'd like to add them.`

If there is no `persona.md` text, it asks this instead: `Tell me about yourself and how you use WhatsApp — your work, your clients, what's urgent for you, what you'd like me to ignore. Write as much as you like.` The person writes a few lines, and it then sends the summary.

What to reply:

- If the summary is right, send `looks good`.
- If something is wrong, say what to change in plain English. For example `Arjun is my driver, not my designer`. It sends a new summary. Repeat until it is right.

**Step 2. Groups.** It lists the person's WhatsApp groups, numbered, and asks:

```
Which groups should I track (up to 15), and for which client? e.g. "3 Sharma website, 5 Gupta SEO" — or "skip"
```

What to reply: the number of each group and the client it belongs to. For example `1 and 4 are Sharma, website`. Or send `skip` and do it later with `list my groups`.

**Step 3. Who's who.** It shows the people the person chats with most:

```
Who's who — the people you chatted with most in the last 30 days:
1. ...
2. ...
```

followed by `Reply like: "1 and 3 are team, 1 designer, 3 SEO; 2 is a client; 4 family". Or say "skip".`

What to reply, for example:

```
1 and 3 are team, 1 designer, 3 SEO; 2 is a client
```

It answers with `Tagged:` and one line per person, then `Say "undo" to take it back.` and `You can keep tagging any time — say "who's who" or "Ravi is my designer".` Names work too (`Ravi is my designer`). Send `skip` (or `no`, `ok`, `later`) if you would rather do it later. Any other reply finishes setup with `No problem — you can say "who's who" any time to tag people.` Suppliers, vendors, partners, dealers, contractors, consultants and agencies are tagged `other`, not team.

If the list says `I haven't seen any contact names yet — they arrive a few minutes after linking. Say "who's who" later.`, wait a few minutes and send `who's who`. Saved contact names come only with a fresh link: an assistant linked before the contacts-by-name update must be re-linked once to get them (README, "Upgrade notes", "Saved contact names").

**Step 4. Done.** The last message is:

```
All set. I'm in trial mode — just talk to me normally, and say "help" any time.
```

## 6. First day: things to try

Ask the person to send these to the assistant. Use their own client names.

1. `digest` sends a digest now. Every item has a number.
2. `what did Sharma say about the invoice?` asks a question. The answer comes with a Sources block.
3. `2` shows item 2 in full.
4. `1 and 3 are done` closes items 1 and 3.
5. `4 is a lead` or `5 is spam` labels an item.
6. `any missed calls in the last 2 days?` lists missed calls.
7. `Ravi is my designer` or `Sharma is a client` tags a person by name, without typing a number. If more than one contact matches, it asks `Which Ravi?`. Reply with the number.
8. `what have you learned` lists the rules and examples it has picked up.
9. `undo` takes back the last change (within 24 hours).
10. `help` shows what the person can say.

To test it for real, ask a friend to send "Can you share the SEO report?" in a tracked group. Within about 3 minutes, `digest` should list it under *Waiting on you*. The full test list is the [First run checklist](../README.md#first-run-checklist).

## 7. First week: teaching it

The assistant learns from plain-English corrections. Tell the person they can just say things like:

- `Gupta's payment messages are always urgent`
- `I don't care about the society group`
- `that's not a lead` (it learns, and closes the matching item)
- `keep it shorter` or `digest at 9am and 7pm`
- `here's more about me: ...` adds to what it knows about them

To remove something it learned: `what have you learned`, then `forget rule 4`. It asks for a plain `yes` first.

Two things to expect:

- **The daily check.** Every morning at 08:00 (or the time in `.env`) it sends `✅ All good — connected to WhatsApp. ...`. If that message does not arrive, something is wrong. See section 8.
- **"Is that right?" checks.** When it is fairly sure but not certain, it asks, for example `I think you want to pause your digests — is that right?`. Reply `yes` and it does it and remembers. Reply `no` and it asks what you would like instead. Anything that deletes or stops something always waits for a plain `yes`.

More detail: [Talking to your assistant](../README.md#talking-to-your-assistant) and [Team, clients and roles by name](../README.md#team-clients-and-roles-by-name).

## 8. Troubleshooting

| What you see | What to do |
|---|---|
| No reply at all | Check Docker Desktop and Ollama are running and the Mac is awake. Then see the logs and exit code in [If it stops](../README.md#if-it-stops). |
| The first reply takes about a minute | Normal after a start or an update. It learns its example phrases again. Wait, and it is quick afterwards. On an 8 GB Mac, also see "Make it faster on 8 GB" in the [Mac guide](../README.md#make-it-faster-on-8-gb). |
| "Waiting for this message" on the phone | The phone could not read the assistant's message. Update the assistant and link again once. See [Upgrade notes](../README.md#upgrade-notes). |
| The QR code does not show | Run the `logs -f` command again, and wait a minute. The code is in the logs while the assistant is not yet linked. If the container has stopped, check the exit code in [If it stops](../README.md#if-it-stops). |
| `open ...: operation not permitted` in Terminal | Give Terminal access to your files. Open System Settings, then Privacy & Security, then Full Disk Access. Turn on Terminal. Quit Terminal and open it again, then repeat the command. |
| The log view will not close | Press Control-C. It only closes the log view. The assistant keeps running. |
| "I haven't seen any contact names yet" | Wait a few minutes after linking, then say `who's who`. |

## 9. Reset or remove a person

Use these steps to remove someone, or to start over. Replace `priya` with the person's name.

1. Stop and remove their container:

```bash
docker compose -f docker-compose.yml -f docker-compose.mac.yml -f docker-compose.override.yml rm -sf agent-priya
```

2. Move their folder to a backup folder. This keeps their chats and settings in case you need them:

```bash
mkdir -p ~/WA-Agent-backups
```

```bash
mv deployments/priya ~/WA-Agent-backups/priya
```

3. Open `docker-compose.override.yml` in TextEdit. Delete the whole `agent-priya:` block (the line `  agent-priya:` and the indented lines under it, up to the next `agent-` line or the end of the file). Save.

   **If no other `agent-` blocks are left in `docker-compose.override.yml`, move the whole file to the backup folder instead.** A file with only `services:` stops Docker Compose working:

```bash
mv docker-compose.override.yml ~/WA-Agent-backups/
```

Until you add a new person with `new-person.sh` (which recreates the file), leave `-f docker-compose.override.yml` out of the commands.

4. On the person's phone, open WhatsApp, then Settings, then Linked devices. Tap the assistant's entry and choose Log out.

### Fresh start with the same name

1. Do steps 1 to 4 above.
2. Run `bash scripts/new-person.sh priya Asia/Kolkata` again. It makes a new folder and adds the `agent-priya` block back.
3. Copy back only the old `.env` file, so the model settings are kept. The copied `.env` also keeps the old time zone (`TZ`), even if you gave a different one to `new-person.sh`. Do not copy anything else (especially not `auth/`):

```bash
cp ~/WA-Agent-backups/priya/.env deployments/priya/.env
```

4. Continue from section 3, step 2 (write `persona.md`), then link WhatsApp again.
