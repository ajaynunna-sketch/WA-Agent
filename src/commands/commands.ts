import { z } from 'zod';
import type { Item, ItemKind, LlmClient, WaPort } from '../types.js';
import type { Db } from './../db/schema.js';
import {
  ContactLabel, MAX_TRACKED_GROUPS, TrackLimitError, addExample, addRule, removeExample, removeRule, saveProfile,
  trackGroup, untrackGroup, type Profile,
} from '../profile/profile.js';
import { buildCommandPrompt } from '../llm/prompts.js';
import { LlmFormatError } from '../llm/client.js';
import { resolveClient } from '../ask/answer.js';
import {
  clearPendingActions, closeItem, deleteUndo, getChat, getMessage, insertPendingAction, insertUndo, lastDigest,
  latestPendingAction, latestUndo, listItems, reopenItem, restoreChatTracking, setChatTracking, setItemKind, upsertChat,
} from '../db/repo.js';

export const PENDING_TTL_MS = 10 * 60_000;
export const UNDO_WINDOW_MS = 24 * 3600_000;
/** How much of the last agent message the command parser sees. */
export const PARSER_CONTEXT_MAX = 2000;

/**
 * At most `max` chars of the last agent message. A long digest keeps its headings and item lines
 * ("• ..." or "1. ...") first, so a correction can still name an item from the start of a multi-part digest.
 */
export function parserContext(text: string, max = PARSER_CONTEXT_MAX): string {
  if (text.length <= max) return text;
  const lines = text.split('\n');
  // Item lines ("• …", "📎 …") and section headings ("📌 *WAITING ON YOU* (2)", or older "*Waiting on you*").
  const keep = (l: string): boolean => l.startsWith('•') || l.startsWith('📎') || /^\d+\. /.test(l) || /^\S{0,3}\s?\*[^*]+\*( \(\d+\))?$/u.test(l.trim());
  const important = lines.filter(keep).join('\n');
  if (!important) return text.slice(0, max);
  if (important.length >= max) return important.slice(0, max);
  // Room left: add the other lines, in order, while they fit.
  const out: string[] = [];
  let budget = max - important.length;
  for (const l of lines) {
    if (keep(l)) { out.push(l); continue; }
    if (l.length + 1 > budget) continue;
    budget -= l.length + 1;
    out.push(l);
  }
  return out.join('\n').slice(0, max);
}

const Time = z.string();
const CommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('correction'), excerpt: z.string(), label: z.string() }),
  z.object({ type: z.literal('add_rule'), text: z.string() }),
  z.object({ type: z.literal('tag'), phone: z.string(), name: z.string(), label: ContactLabel, role: z.string().nullish() }),
  z.object({ type: z.literal('mute'), target: z.string() }),
  z.object({ type: z.literal('unmute'), target: z.string() }),
  z.object({
    type: z.literal('set_digest'),
    times: z.array(Time).nullish(),
    maxLength: z.enum(['short', 'medium', 'long']).nullish(),
  }),
  z.object({ type: z.literal('show_learned') }),
  z.object({ type: z.literal('forget_rule'), id: z.number().int() }),
  z.object({ type: z.literal('forget_example'), id: z.number().int() }),
  z.object({ type: z.literal('list_groups') }),
  z.object({ type: z.literal('track_group'), index: z.number().int(), client: z.string(), purpose: z.string() }),
  z.object({ type: z.literal('untrack_group'), index: z.number().int() }),
  z.object({ type: z.literal('close_item'), who: z.string() }),
  z.object({ type: z.literal('digest_now'), sinceDays: z.number().int().min(1).max(30).optional() }),
  z.object({ type: z.literal('end_trial') }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('undo') }),
  z.object({ type: z.literal('confirm') }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('not_a_command') }),
]);
export type Command = z.infer<typeof CommandSchema>;

export async function parseCommand(llm: LlmClient, text: string, lastAgentMessage: string | null): Promise<Command> {
  const t = text.trim().toLowerCase();
  if (t === 'yes' || t === 'y' || t === 'confirm') return { type: 'confirm' };
  if (t === 'no' || t === 'cancel') return { type: 'cancel' };
  if (t === 'undo') return { type: 'undo' };
  try {
    const { system, user } = buildCommandPrompt(text, lastAgentMessage === null ? null : parserContext(lastAgentMessage));
    return await llm.json({ system, user, schema: CommandSchema, priority: 'ask', size: 'small' });
  } catch (e) {
    // Unusable model output is "not a command"; a model that can't be reached is the caller's to report.
    if (e instanceof LlmFormatError || e instanceof z.ZodError) return { type: 'not_a_command' };
    throw e;
  }
}

export interface CommandDeps {
  db: Db;
  llm: LlmClient;
  wa: WaPort;
  profilePath: string;
  getProfile: () => Profile;
  setProfile: (p: Profile) => void;
  runDigestNow: (w: { sinceHours?: number }) => Promise<void>;
  onDigestSettingsChanged: () => void;
}

// ---------- group numbering (in memory, per process, per db) ----------

const groupLists = new WeakMap<Db, Map<number, { id: string; name: string }>>();

// ---------- helpers ----------

export const clean = (s: string, max = 60): string => s.replace(/\s+/g, ' ').trim().slice(0, max);
const digitsOf = (s: string): string => s.replace(/\D/g, '');
export const jidName = (p: Profile, jid: string): string =>
  p.trackedGroups.find((g) => g.jid === jid)?.name
  ?? p.people.find((x) => `${digitsOf(x.phone)}@s.whatsapp.net` === jid)?.name
  ?? jid.split('@')[0]!;
/** Like jidName, but also knows chat names from the database and the last "list my groups". */
export function chatName(deps: Pick<CommandDeps, 'db'>, p: Profile, jid: string): string {
  const known = jidName(p, jid);
  if (known !== jid.split('@')[0]) return known;
  for (const g of groupLists.get(deps.db)?.values() ?? []) if (g.id === jid) return g.name;
  return getChat(deps.db, jid)?.name ?? known;
}
export const isDigestTime = (t: string): boolean => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
export const DONE = (d: string): string => `Done: ${d}. Reply "undo" to revert.`;
const NOOP = "Nothing to change — that's already done.";
const PLEASE_LIST = 'I need to show you the numbered group list first — say "list my groups".';

type ChatSnap = { id: string; tracked: number; client: string | null; purpose: string | null } | { id: string; absent: true };
type Person = Profile['people'][number];
type Rule = Profile['rules'][number];
type Example = Profile['examples'][number];
/** Inverse deltas, applied to the CURRENT profile so unrelated later changes survive an undo. */
export type UndoOp =
  | { k: 'removeRule'; id: number }
  | { k: 'removeExample'; id: number }
  | { k: 'restoreRule'; rule: Rule }
  | { k: 'restoreExample'; example: Example }
  | { k: 'person'; added: Person; removed: Person[] }
  | { k: 'muted'; jid: string; was: boolean }
  | { k: 'digest'; times: string[]; maxLength: 'short' | 'medium' | 'long' }
  | { k: 'trackedGroup'; jid: string; prev: Profile['trackedGroups'][number] | null }
  | { k: 'trial'; prev: boolean }
  /**
   * Reverses a persona merge: restores the previous persona-derived fields, rules and people. It puts back
   * about/definitions/digest/persona as whole fields, which assumes undo is LIFO (one step per owner
   * message, newest first) so no later change to those fields is still in place when it runs; a later
   * change that is not undoable (e.g. a hand edit of profile.yaml) to those fields would be overwritten.
   */
  | {
    k: 'persona'; about: string; definitions: Profile['definitions']; digest: Profile['digest']; persona: string;
    rulesAdded: number[]; rulesRemoved: Rule[]; peopleAdded: Person[]; peopleRemoved: Person[];
  };
export interface UndoPayload { ops?: UndoOp[]; chats?: ChatSnap[]; reopen?: number[]; kinds?: { id: number; kind: ItemKind }[]; digest?: boolean }

function applyUndoOp(p: Profile, op: UndoOp): Profile {
  switch (op.k) {
    case 'removeRule': return { ...p, rules: p.rules.filter((r) => r.id !== op.id) };
    case 'removeExample': return { ...p, examples: p.examples.filter((e) => e.id !== op.id) };
    case 'restoreRule':
      return p.rules.some((r) => r.id === op.rule.id) ? p
        : { ...p, rules: [...p.rules, op.rule].sort((a, b) => a.id - b.id) };
    case 'restoreExample':
      return p.examples.some((e) => e.id === op.example.id) ? p
        : { ...p, examples: [...p.examples, op.example].sort((a, b) => a.id - b.id) };
    case 'person': {
      const same = (a: Person, b: Person): boolean => a.name === b.name && a.phone === b.phone && a.label === b.label;
      return { ...p, people: [...p.people.filter((x) => !same(x, op.added)), ...op.removed] };
    }
    case 'muted': {
      const rest = p.muted.filter((j) => j !== op.jid);
      return { ...p, muted: op.was ? [...rest, op.jid] : rest };
    }
    case 'digest': return { ...p, digest: { ...p.digest, times: op.times, maxLength: op.maxLength } };
    case 'trackedGroup': {
      const rest = p.trackedGroups.filter((g) => g.jid !== op.jid);
      return { ...p, trackedGroups: op.prev ? [...rest, op.prev] : rest };
    }
    case 'trial': return { ...p, trial: op.prev };
    case 'persona': {
      const same = (a: Person, b: Person): boolean => a.name === b.name && a.phone === b.phone && a.label === b.label;
      const rules = [
        ...p.rules.filter((r) => !op.rulesAdded.includes(r.id)),
        ...op.rulesRemoved.filter((r) => !p.rules.some((x) => x.id === r.id)),
      ].sort((a, b) => a.id - b.id);
      const kept = p.people.filter((x) => !op.peopleAdded.some((a) => same(a, x)));
      const people = [...kept, ...op.peopleRemoved.filter((r) => !kept.some((x) => same(x, r)))];
      return { ...p, about: op.about, definitions: op.definitions, digest: op.digest, persona: op.persona, rules, people };
    }
  }
}

type PendingOp =
  | { t: 'forget_rule'; id: number }
  | { t: 'forget_example'; id: number }
  | { t: 'mute'; jid: string }
  | { t: 'end_trial' }
  | { t: 'untrack'; jid: string }
  | { t: 'close'; ids: number[] };
interface PendingPayload { description: string; op: PendingOp }

export const KIND_NAMES: Record<ItemKind, string> = { request: 'a request', lead: 'a lead', expected_reply: 'an expected reply' };

const KIND_WORDS: Record<ItemKind, string> = {
  lead: 'lead|enquiry|inquiry|prospect',
  expected_reply: String.raw`(?:expected|awaited)(?:\s+repl\w*)?|repl(?:y|ies)|answer`,
  request: 'request|task|todo|to do|action',
};
const KINDS = Object.keys(KIND_WORDS) as ItemKind[];
const NEGATED = (k: ItemKind): RegExp =>
  new RegExp(String.raw`\b(?:not|no|isn'?t|aren'?t|wasn'?t|never)\s+(?:an?\s+|the\s+|really\s+|actually\s+)?(?:${KIND_WORDS[k]})\b`, 'g');
const POSITIVE = (k: ItemKind): RegExp => new RegExp(String.raw`\b(?:${KIND_WORDS[k]})\b`);

const DISMISS = /\b(?:spam|ignore|ignored|junk|irrelevant)\b/;
const NEGATED_DISMISS = new RegExp(
  String.raw`\b(?:not|no|isn'?t|aren'?t|wasn'?t|never|don'?t|do not|doesn'?t|does not)\s+(?:an?\s+|the\s+|really\s+|actually\s+)?(?:spam|ignore|ignored|junk|irrelevant)\b`,
  'g',
);

/**
 * What an owner's label means for an item of `targetKind`: a kind named positively relabels it
 * ("isn't a request, it's a lead" → lead); spam/ignore/junk/irrelevant, or a negation of the item's
 * own kind ("not a lead" on a lead), closes it; a negated dismissal ("not spam", "don't ignore this") never does; anything else ("urgent", "not urgent", "not a lead"
 * on a request) is learned only (null).
 */
export function labelAction(label: string, targetKind: ItemKind): ItemKind | 'close' | null {
  // "not spam", "don't ignore this": a negated dismissal is learned only, never a close.
  const l = label.toLowerCase().replace(/[‘’]/g, "'").replace(NEGATED_DISMISS, ' ');
  if (DISMISS.test(l)) return 'close';
  const rest = KINDS.reduce((acc, k) => acc.replace(NEGATED(k), ' '), l);
  const positive = KINDS.filter((k) => POSITIVE(k).test(rest));
  if (positive.length) return positive.includes(targetKind) ? targetKind : positive[0]!;
  return NEGATED(targetKind).test(l) ? 'close' : null;
}

const KIND_LABELS: Record<ItemKind, string> = { request: 'request', lead: 'lead', expected_reply: 'expected reply' };
/** The label stored with a learned example; "not a lead" on a request becomes "request, not a lead". */
export function exampleLabel(label: string, targetKind: ItemKind): string {
  const l = label.toLowerCase().replace(/[‘’]/g, "'");
  const negatesOther = KINDS.some((k) => k !== targetKind && new RegExp(NEGATED(k).source).test(l));
  return negatesOther && !labelAction(label, targetKind) ? `${KIND_LABELS[targetKind]}, ${label}` : label;
}

const normWords = (t: string): string[] => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Open items listed in the last digest that the corrected excerpt refers to: the excerpt and the
 * item's summary or source message text contain one another (case-insensitive, whole words), or
 * most of the excerpt's words appear in them.
 */
function correctionMatches(db: Db, excerpt: string): Item[] {
  const digest = lastDigest(db)?.content.toLowerCase();
  if (!digest) return [];
  const listed = listItems(db, { status: 'open' }).filter((i) => i.summary.trim() && digest.includes(i.summary.trim().toLowerCase()));
  if (listed.length === 0) return [];
  const ex = normWords(excerpt).join(' ');
  if (!ex) return [];
  const contains = (a: string, b: string): boolean => b.length >= 8 && ` ${a} `.includes(` ${b} `);
  const texts = (i: Item): string[] => {
    const m = getMessage(db, i.sourceMessageId);
    return [i.summary, m?.text ?? m?.mediaCaption ?? ''].map((t) => normWords(t).join(' ')).filter(Boolean);
  };
  const strong = listed.filter((i) => texts(i).some((t) => contains(t, ex) || contains(ex, t)));
  if (strong.length) return strong;
  const exWords = new Set(normWords(excerpt).filter((w) => w.length >= 3));
  if (exWords.size === 0) return [];
  return listed.filter((i) => {
    const have = new Set(texts(i).flatMap((t) => t.split(' ')));
    let n = 0;
    for (const w of exWords) if (have.has(w)) n++;
    return n / exWords.size >= 0.6;
  });
}

/** One undo entry per owner message. */
export function logUndoEntry(deps: CommandDeps, now: number, u: UndoPayload): void {
  insertUndo(deps.db, now, u);
}

function snapChat(db: Db, id: string): ChatSnap {
  const c = getChat(db, id);
  return c ? { id, tracked: c.tracked, client: c.client, purpose: c.purpose } : { id, absent: true };
}

export function commit(deps: CommandDeps, p: Profile): void {
  saveProfile(deps.profilePath, p);
  deps.setProfile(p);
}

/** Resolves a mute/unmute target to a chat JID, or a reason string. */
export function resolveTarget(deps: CommandDeps, target: string): { jid: string } | { error: string } {
  const t = target.trim();
  const ask = `I couldn't tell who "${clean(t, 40)}" is — try their group number from "list my groups", their phone number, or a name I know.`;
  if (/^\d{1,3}$/.test(t)) {
    const g = groupLists.get(deps.db)?.get(Number(t));
    return g ? { jid: g.id } : { error: PLEASE_LIST };
  }
  if (/^[+\d][\d\s\-()+]*$/.test(t) && digitsOf(t).length >= 7) return { jid: `${digitsOf(t)}@s.whatsapp.net` };
  if (t.endsWith('@g.us') || t.endsWith('@s.whatsapp.net')) return { jid: t };
  if (!t) return { error: ask };
  const p = deps.getProfile();
  const lower = t.toLowerCase();
  const direct = p.trackedGroups.filter((g) => g.name.toLowerCase() === lower).map((g) => g.jid);
  if (direct.length === 1) return { jid: direct[0]! };
  const r = resolveClient(deps.db, p, t);
  const ids = r.ids.filter((i) => i.endsWith('@g.us') || i.endsWith('@s.whatsapp.net'));
  if (ids.length === 1 && !('ambiguous' in r)) return { jid: ids[0]! };
  return { error: ask };
}

export function stash(deps: CommandDeps, now: number, description: string, op: PendingOp): string {
  clearPendingActions(deps.db); // one pending at a time: this replaces any pending clarification
  insertPendingAction(deps.db, now, { description, op } satisfies PendingPayload);
  return `About to ${description}. Reply "yes" to confirm.`;
}

// ---------- execute ----------

export async function executeCommand(deps: CommandDeps, cmd: Command, now: number): Promise<string> {
  const { db } = deps;
  const p = deps.getProfile();
  const logUndo = (u: UndoPayload): void => logUndoEntry(deps, now, u);

  switch (cmd.type) {
    case 'not_a_command':
      return '';

    case 'confirm': return confirm(deps, now);
    case 'cancel': {
      const pending = latestPendingAction(db);
      clearPendingActions(db);
      return pending && now - pending.createdAt <= PENDING_TTL_MS ? 'Okay, cancelled.' : 'Nothing to cancel.';
    }
    case 'undo': return undo(deps, now);

    case 'correction': {
      const excerpt = clean(cmd.excerpt, 500);
      const label = clean(cmd.label);
      if (!excerpt || !label) return 'Which message should I learn from, and what should I call it? For example: "the Priya one is a lead".';
      const matches = correctionMatches(db, excerpt);
      if (matches.length > 1) {
        const list = matches.slice(0, 5).map((i) => `• ${JSON.stringify(clean(i.summary, 80))}`).join('\n');
        return `That matches more than one item from the last digest:\n${list}\nWhich one did you mean? Say it again with more of its text.`;
      }
      const withEx = addExample(p, excerpt, label);
      const undo: UndoPayload = { ops: [{ k: 'removeExample', id: withEx.examples[withEx.examples.length - 1]!.id }] };
      let fixed = '';
      const target = matches[0];
      if (target) {
        const kind = labelAction(label, target.kind);
        if (kind === 'close') {
          closeItem(db, target.id, 'command', now);
          undo.reopen = [target.id];
          fixed = ` and closed "${clean(target.summary, 80)}"`;
        } else if (kind !== null && kind !== target.kind) {
          setItemKind(db, target.id, kind);
          undo.kinds = [{ id: target.id, kind: target.kind }];
          fixed = ` and marked "${clean(target.summary, 80)}" as ${KIND_NAMES[kind]}`;
        }
      }
      logUndo(undo);
      commit(deps, withEx);
      return DONE(`learned that "${clean(excerpt, 80)}" is ${label}${fixed}`);
    }
    case 'add_rule': {
      const text = clean(cmd.text, 300);
      if (!text) return 'What should the rule say?';
      const withRule = addRule(p, text);
      logUndo({ ops: [{ k: 'removeRule', id: withRule.rules[withRule.rules.length - 1]!.id }] });
      commit(deps, withRule);
      return DONE(`added rule "${text}"`);
    }
    case 'tag': {
      const name = clean(cmd.name);
      const d = digitsOf(cmd.phone);
      if (!d || !name) return 'Who should I tag? Send their name and phone number, for example "Priya +91 98765 43210 is a client".';
      // Same number with/without country code counts as the same person (>=10 digits suffix match).
      const same = (a: string, b: string): boolean => a === b || (Math.min(a.length, b.length) >= 10 && (a.endsWith(b) || b.endsWith(a)));
      const people = p.people.filter((x) => !same(digitsOf(x.phone), d));
      const role = clean(cmd.role ?? '');
      const added: Person = { name, phone: `+${d}`, label: cmd.label, ...(role ? { role } : {}) };
      logUndo({ ops: [{ k: 'person', added, removed: p.people.filter((x) => !people.includes(x)) }] });
      commit(deps, { ...p, people: [...people, added] });
      return DONE(`tagged ${name} as ${cmd.label}`);
    }

    case 'forget_rule': {
      const rule = p.rules.find((r) => r.id === cmd.id);
      if (!rule) return `I don't have a rule #${cmd.id}. Say "what have you learned" to see them.`;
      return stash(deps, now, `forget rule #${rule.id} (${JSON.stringify(clean(rule.text, 80))})`, { t: 'forget_rule', id: rule.id });
    }
    case 'forget_example': {
      const ex = p.examples.find((e) => e.id === cmd.id);
      if (!ex) return `I don't have an example E${cmd.id}. Say "what have you learned" to see them.`;
      return stash(deps, now, `forget example E${ex.id} (${JSON.stringify(clean(ex.excerpt, 80))} → ${clean(ex.label)})`, { t: 'forget_example', id: ex.id });
    }
    case 'mute': {
      const r = resolveTarget(deps, cmd.target);
      if ('error' in r) return r.error;
      if (p.muted.includes(r.jid)) return `${chatName(deps, p, r.jid)} is already muted.`;
      return stash(deps, now, `mute ${chatName(deps, p, r.jid)}`, { t: 'mute', jid: r.jid });
    }
    case 'unmute': {
      const r = resolveTarget(deps, cmd.target);
      if ('error' in r) return r.error;
      if (!p.muted.includes(r.jid)) return `${chatName(deps, p, r.jid)} isn't muted.`;
      logUndo({ ops: [{ k: 'muted', jid: r.jid, was: true }] });
      commit(deps, { ...p, muted: p.muted.filter((j) => j !== r.jid) });
      return DONE(`unmuted ${chatName(deps, p, r.jid)}`);
    }
    case 'end_trial':
      if (!p.trial) return 'Trial mode is already off.';
      return stash(deps, now, 'end trial mode (digests will no longer be marked as trial)', { t: 'end_trial' });

    case 'set_digest': {
      const times = cmd.times ?? undefined;
      const maxLength = cmd.maxLength ?? undefined;
      if (times === undefined && maxLength === undefined) return 'What would you like to change — when digests arrive (like "digest at 9am and 7pm") or how long they are (short, medium or long)?';
      if (times !== undefined) {
        if (times.length === 0 || !times.every(isDigestTime)) {
          return 'I couldn\'t read those times — try something like "digest at 9am and 7pm".';
        }
      }
      logUndo({ ops: [{ k: 'digest', times: p.digest.times, maxLength: p.digest.maxLength }], digest: true });
      commit(deps, { ...p, digest: { ...p.digest, times: times ?? p.digest.times, maxLength: maxLength ?? p.digest.maxLength } });
      deps.onDigestSettingsChanged();
      const bits = [times && `times ${times.join(', ')}`, maxLength && `length ${maxLength}`].filter(Boolean);
      return DONE(`digest set to ${bits.join(', ')}`);
    }

    case 'show_learned': {
      if (!p.rules.length && !p.examples.length) return "I haven't learned any rules or examples yet.";
      const short = (t: string): string => { const c = clean(t, 500); return c.length > 80 ? `${c.slice(0, 79)}…` : c; };
      const parts: string[] = [];
      if (p.rules.length) parts.push(`Rules:\n${p.rules.map((r) => `#${r.id} ${r.text}`).join('\n')}`);
      if (p.examples.length) parts.push(`Examples:\n${p.examples.map((e) => `E${e.id} "${short(e.excerpt)}" → ${e.label}`).join('\n')}`);
      const hint = [p.rules[0] && `"forget rule ${p.rules[0].id}"`, p.examples[0] && `"forget example ${p.examples[0].id}"`].filter(Boolean).join(' or ');
      parts.push(`To remove one, say ${hint}.`);
      return parts.join('\n\n');
    }

    case 'list_groups': {
      let all: { id: string; name: string }[];
      try { all = await deps.wa.listGroups(); } catch { return "I couldn't load your groups right now. Try again in a minute."; }
      const groups = all.slice().sort((a, b) => a.name.localeCompare(b.name));
      groupLists.set(db, new Map(groups.map((g, i) => [i + 1, g])));
      if (groups.length === 0) return 'No groups found.';
      const tracked = new Set(p.trackedGroups.map((g) => g.jid));
      return groups.map((g, i) => `${i + 1}. ${g.name}${tracked.has(g.id) ? ' ✅' : ''}`).join('\n');
    }
    case 'track_group': {
      const g = groupLists.get(db)?.get(cmd.index);
      if (!g) return PLEASE_LIST;
      const client = clean(cmd.client);
      const purpose = clean(cmd.purpose, 200);
      const before = snapChat(db, g.id);
      let next: Profile;
      try {
        next = trackGroup(p, { jid: g.id, name: g.name, client, purpose });
      } catch (e) {
        if (e instanceof TrackLimitError) return `You're already tracking ${MAX_TRACKED_GROUPS} groups — untrack one first.`;
        throw e;
      }
      logUndo({ ops: [{ k: 'trackedGroup', jid: g.id, prev: p.trackedGroups.find((x) => x.jid === g.id) ?? null }], chats: [before] });
      commit(deps, next);
      upsertChat(db, { id: g.id, type: 'group', name: g.name });
      setChatTracking(db, g.id, true, client, purpose);
      return DONE(`now tracking ${g.name} (${client})`);
    }
    case 'untrack_group': {
      const g = groupLists.get(db)?.get(cmd.index);
      if (!g) return PLEASE_LIST;
      if (!p.trackedGroups.some((x) => x.jid === g.id)) return `${g.name} isn't tracked.`;
      return stash(deps, now, `stop tracking ${g.name}`, { t: 'untrack', jid: g.id });
    }

    case 'close_item': {
      const who = clean(cmd.who, 80);
      const r = resolveClient(db, p, who);
      if ('ambiguous' in r) return `"${who}" matches more than one: ${r.ambiguous.join(', ')}. Which one did you mean?`;
      const items = listItems(db, { status: 'open', chatIds: r.ids });
      if (items.length === 0) return `No open items for ${who}.`;
      if (items.length > 1) return stash(deps, now, `close ${items.length} open items for ${who}`, { t: 'close', ids: items.map((i) => i.id) });
      closeItem(db, items[0]!.id, 'command', now);
      logUndo({ reopen: [items[0]!.id] });
      return DONE(`closed "${clean(items[0]!.summary, 80)}"`);
    }

    case 'digest_now':
      await deps.runDigestNow(cmd.sinceDays ? { sinceHours: cmd.sinceDays * 24 } : {});
      return ''; // the digest itself is the reply (and stays the last agent message for corrections)
    case 'pause':
      commit(deps, { ...p, paused: true });
      return 'Paused scheduled digests. I still read new messages and answer you here. Say "resume" to start them again.';
    case 'resume':
      commit(deps, { ...p, paused: false });
      return 'Resumed scheduled digests.';
  }
}

function confirm(deps: CommandDeps, now: number): string {
  const { db } = deps;
  const newest = latestPendingAction<PendingPayload & { kind?: string }>(db);
  // Clarifications and the who's who list have a kind; a stashed confirmation has none.
  if (!newest || newest.payload.kind !== undefined) return "There's nothing waiting for a yes right now.";
  clearPendingActions(db);
  if (now - newest.createdAt > PENDING_TTL_MS) return 'That was more than 10 minutes ago, so I let it go — just ask again.';
  const { op, description } = newest.payload;
  const p = deps.getProfile();
  const log = (u: UndoPayload): void => { insertUndo(db, now, u); };
  switch (op.t) {
    case 'forget_rule': {
      const r = removeRule(p, op.id);
      if (!r.removed) return NOOP;
      log({ ops: [{ k: 'restoreRule', rule: p.rules.find((x) => x.id === op.id)! }] });
      commit(deps, r.profile);
      break;
    }
    case 'forget_example': {
      const r = removeExample(p, op.id);
      if (!r.removed) return NOOP;
      log({ ops: [{ k: 'restoreExample', example: p.examples.find((x) => x.id === op.id)! }] });
      commit(deps, r.profile);
      break;
    }
    case 'mute':
      if (p.muted.includes(op.jid)) return NOOP;
      log({ ops: [{ k: 'muted', jid: op.jid, was: false }] });
      commit(deps, { ...p, muted: p.muted.includes(op.jid) ? p.muted : [...p.muted, op.jid] });
      break;
    case 'end_trial':
      if (!p.trial) return NOOP;
      log({ ops: [{ k: 'trial', prev: true }] });
      commit(deps, { ...p, trial: false });
      break;
    case 'untrack': {
      const prev = p.trackedGroups.find((g) => g.jid === op.jid);
      if (!prev) return NOOP;
      log({ ops: [{ k: 'trackedGroup', jid: op.jid, prev }], chats: [snapChat(db, op.jid)] });
      commit(deps, untrackGroup(p, op.jid));
      setChatTracking(db, op.jid, false);
      break;
    }
    case 'close': {
      // Open or gone stale: a stale item is still not done, so a confirmed close closes it too.
      const open = listItems(db).filter((i) => op.ids.includes(i.id) && i.status !== 'closed');
      if (open.length === 0) return NOOP;
      for (const i of open) closeItem(db, i.id, 'command', now);
      log({ reopen: open.map((i) => i.id) });
      break;
    }
  }
  return DONE(description);
}

function undo(deps: CommandDeps, now: number): string {
  const { db } = deps;
  const entry = latestUndo<UndoPayload>(db, now - UNDO_WINDOW_MS);
  if (!entry) return 'Nothing to undo.';
  const u = entry.payload;
  if (u.ops?.length) commit(deps, u.ops.reduceRight((acc, op) => applyUndoOp(acc, op), deps.getProfile()));
  for (const c of u.chats ?? []) {
    if ('absent' in c) restoreChatTracking(db, c.id, { tracked: 0, client: null, purpose: null });
    else restoreChatTracking(db, c.id, c);
  }
  for (const id of u.reopen ?? []) reopenItem(db, id);
  for (const k of u.kinds ?? []) setItemKind(db, k.id, k.kind);
  if (u.digest) deps.onDigestSettingsChanged();
  deleteUndo(db, entry.id);
  return 'Undone.';
}
