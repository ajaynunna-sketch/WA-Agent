import { z } from 'zod';
import { LlmFormatError } from '../llm/client.js';
import { addExample, addRule, labelFor, type Profile } from '../profile/profile.js';
import { buildFeedbackPrompt } from '../llm/prompts.js';
import { chatPhoneJid, getChat } from '../db/repo.js';
import {
  chatName, clean, commit, isDigestTime, logUndoEntry, resolveTarget, stash, type CommandDeps, type UndoPayload,
} from '../commands/commands.js';

const strings = (max: number) => z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
  .transform((a) => a.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()).slice(0, max)).catch([]);

const Feedback = z.object({
  rules: strings(3).transform((a) => a.map((r) => r.slice(0, 200))),
  mute: strings(10),
  digest: z.preprocess((v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}), z.object({
    maxLength: z.enum(['short', 'medium', 'long']).optional().catch(undefined),
    times: strings(6),
  })).catch({ maxLength: undefined, times: [] }),
  examples: z.preprocess((v) => (Array.isArray(v) ? v : []), z.array(z.unknown()))
    .transform((a) => a.flatMap((x) => {
      const o = x as { excerpt?: unknown; label?: unknown } | null;
      return o && typeof o.excerpt === 'string' && typeof o.label === 'string' && o.excerpt.trim() && o.label.trim()
        ? [{ excerpt: o.excerpt.trim(), label: o.label.trim() }] : [];
    }).slice(0, 3)).catch([]),
});

/** A tracked group, or a chat whose person is labelled client or VIP: muting it needs a yes. */
function isClientChat(deps: CommandDeps, p: Profile, jid: string): boolean {
  const chat = getChat(deps.db, jid);
  if (p.trackedGroups.some((g) => g.jid === jid) || chat?.tracked) return true;
  const label = labelFor(p, chatPhoneJid(chat, jid) ?? jid)?.label;
  return label === 'client' || label === 'vip';
}

/** Learns from a plain-English preference. Returns the reply, or null when nothing usable was found. */
export async function learnFeedback(deps: CommandDeps & { now: number }, text: string): Promise<string | null> {
  const { system, user } = buildFeedbackPrompt(deps.getProfile(), text);
  let fb: z.infer<typeof Feedback>;
  try {
    fb = await deps.llm.json({ system, user, schema: Feedback, priority: 'ask', size: 'understand' });
  } catch (e) {
    if (e instanceof LlmFormatError) return null;
    throw e;
  }

  let p: Profile = deps.getProfile();
  const ops: NonNullable<UndoPayload['ops']> = [];
  const did: string[] = [];
  const notes: string[] = [];

  for (const raw of fb.rules) {
    const r = clean(raw, 200);
    if (!r || p.rules.some((x) => x.text.toLowerCase() === r.toLowerCase())) continue;
    p = addRule(p, r);
    ops.push({ k: 'removeRule', id: p.rules[p.rules.length - 1]!.id });
    did.push(`noted the rule "${r}"`);
  }

  // A client chat is never muted from a general remark: the first one is asked about (one pending question).
  let confirmMute: { jid: string; name: string } | null = null;
  for (const name of fb.mute) {
    const r = resolveTarget({ ...deps, getProfile: () => p }, name);
    if ('error' in r) { notes.push(`I couldn't find a chat called ${clean(name, 40)}.`); continue; }
    if (p.muted.includes(r.jid)) continue;
    const shown = labelFor(p, r.jid)?.name ?? chatName(deps, p, r.jid);
    if (isClientChat(deps, p, r.jid)) {
      if (!confirmMute) confirmMute = { jid: r.jid, name: shown };
      else notes.push(`I didn't mute ${shown} either — it's a client chat. Say "mute ${shown}" if you're sure.`);
      continue;
    }
    ops.push({ k: 'muted', jid: r.jid, was: false });
    did.push(`muted ${shown}`);
    p = { ...p, muted: [...p.muted, r.jid] };
  }

  const validTimes = fb.digest.times.filter(isDigestTime);
  const badTimes = fb.digest.times.filter((t) => !isDigestTime(t));
  if (badTimes.length) notes.push(`I ignored ${badTimes.map((t) => `"${clean(t, 20)}"`).join(', ')} because I couldn't read it as a time of day.`);
  const maxLength = fb.digest.maxLength;
  const times = validTimes.length ? validTimes : undefined;
  if (times || maxLength) {
    ops.push({ k: 'digest', times: p.digest.times, maxLength: p.digest.maxLength });
    p = { ...p, digest: { ...p.digest, times: times ?? p.digest.times, maxLength: maxLength ?? p.digest.maxLength } };
    if (maxLength) did.push(`made digests ${maxLength}`);
    if (times) did.push(`set digest times to ${times.join(', ')}`);
  }

  for (const ex of fb.examples) {
    p = addExample(p, clean(ex.excerpt, 500), clean(ex.label));
    ops.push({ k: 'removeExample', id: p.examples[p.examples.length - 1]!.id });
    did.push(`learned that "${clean(ex.excerpt, 80)}" is ${clean(ex.label)}`);
  }

  const ask = confirmMute ? askToMute(deps, confirmMute) : '';
  if (did.length === 0) {
    if (ask) return notes.length ? `${notes.join(' ')}\n${ask}` : ask;
    return notes.length ? `I didn't change anything. ${notes.join(' ')}` : null;
  }

  logUndoEntry(deps, deps.now, { ops, ...(times || maxLength ? { digest: true } : {}) });
  commit(deps, p);
  if (times || maxLength) deps.onDigestSettingsChanged();
  const reply = `Got it — ${did.join(', ')}. ${notes.length ? `${notes.join(' ')} ` : ''}Say "undo" to take it back.`;
  return ask ? `${reply}\n${ask}` : reply;
}

/** Stashes the mute as a pending confirmation (the usual "yes" flow) and returns the question. */
function askToMute(deps: CommandDeps & { now: number }, t: { jid: string; name: string }): string {
  stash(deps, deps.now, `mute ${t.name}`, { t: 'mute', jid: t.jid });
  return `Mute ${t.name}? It's one of your client chats. Reply yes to confirm.`;
}
